import { createHash } from 'node:crypto';
import {
  APPEAL_ADVICE,
  APPEAL_REVIEW_KINDS,
  appealTextHash,
  CAMPAIGN_ID,
  isOneLine,
  isPlainText,
  MAX_APPEAL_CHARS,
  MAX_REASON_CHARS,
  OUTCOMES,
  parseAddress,
  ReppoVerdict,
  shareFor,
  type Address,
  type AppealAdvice,
  type AppealReviewKind,
  type Outcome,
} from '@thuli/core';
import { instant, shifted, StoreError, wholeNumber, type Db, type Queryable } from './db.ts';
import { bumpDay } from './limits.ts';

// Appeals take the campaign's own advisory lock (namespace 1005, see campaigns.ts), because filing reads the ask and
// settling changes it and its slot: both must see the ask exactly as decideAsk and the slot count leave it.

/**
 * Appeals filed across every campaign in one UTC day, because each one buys an outside check that no sign-in or
 * payment pays for (C24). Counted only for an appeal that is queued.
 */
export const APPEALS_DAY_MAX = 20;
/** The store's day counter the appeal ceiling counts in, a name of its own. */
export const APPEALS_DAY_COUNTER = 'campaign-appeals';
/**
 * Appeals one campaign may file in one UTC day, half of APPEALS_DAY_MAX, so one campaign's wallets can never use up the
 * day for every other campaign (C24). Counted under campaignAppealsCounter.
 */
export const APPEALS_PER_CAMPAIGN_DAY = 10;
/** The longest note from the outside check that is kept, in characters, the same cap as a model's reason. */
export const MAX_REPPO_NOTE_CHARS = 280;
/** The longest decision word from the outside check that is kept, in characters. */
export const MAX_REPPO_DECISION_CHARS = 64;
/** The longest note the owner may keep with a settlement, in characters. */
export const MAX_OWNER_NOTE_CHARS = 1_000;
/** The longest cause kept with a check that ended unchecked, in characters. */
export const MAX_CHECK_NOTE_CHARS = 120;
/** The cause takeAppeal keeps on an appeal it ends because the ask no longer has the appealed action and rule. */
export const APPEAL_DECISION_CHANGED = 'the decision changed after the appeal';
/** How long a check that holds an evaluation id is followed, in seconds from its submit mark: a day. */
export const APPEAL_LOOKUP_MAX_SECONDS = 86_400;
/** The cause kept on a check whose evaluation did not finish within APPEAL_LOOKUP_MAX_SECONDS. */
export const APPEAL_LOOKUP_EXPIRED = 'the outside check did not finish in a day';
/** The cause kept on a check ended while a submit to it may have been charged for with no evaluation id to show. */
export const APPEAL_MAYBE_PAID = 'the outside check may already have been paid for';
/**
 * The calls to the appeal review graph one appeal may cause, the first and one more (C66). The table's own CHECK on
 * review_tries holds the same number, so no caller can raise it.
 */
export const APPEAL_REVIEW_MAX_TRIES = 2;
/** The cause kept on a review that cannot be made because the decision kept no record of the wallet's facts. */
export const APPEAL_REVIEW_NO_RECORD = 'the decision kept no record to review';
/** The cause kept on a review whose every allowed call ended with nothing Thuli could keep. */
export const APPEAL_REVIEW_NO_ANSWER = 'the review gave no usable answer';
/** The most reviews one call to takeAppealReview ends because their last allowed call never reported back. */
const REVIEW_SWEEP_MAX = 100;
/** The longest request id kept with a review, in characters, and its shape: the bound asks.serv_request_id has. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

// The same ceilings asks and relays have (C41): a lease or a retry wait of at most a day, at most 100 attempts.
const MAX_WAIT_SECONDS = 86_400;
// takeAppeal judges at most 1,000 waiting appeals a call, so ending a long run of appeals that can never be checked is
// bounded work per call (C41); the next call carries on where it stopped. It locks them one at a time, so takers
// running together each hold only the appeal they are judging and never skip one another's whole backlog.
const TAKE_LOOK_MAX = 1_000;
const MAX_ATTEMPTS = 100;
const MAX_INTEGER = 2_147_483_647;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
// The id shape the worker's Reppo client accepts from Reppo, so a stored id is one it can look up again.
const EVAL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ROUTES: readonly string[] = ['ship', 'review', 'block'];

export type AppealCheckStatus = 'queued' | 'checking' | 'checked' | 'unchecked';
export type AppealOutcome = 'open' | 'reversed' | 'upheld';
export type ReppoRoute = 'ship' | 'review' | 'block';
export type ReppoConfidence = ReppoVerdict['confidence'];
export type AddAppealResult = 'queued' | 'exists' | 'unknown' | 'undecided' | 'approved' | 'busy';
export type ReleaseAppealResult = 'queued' | 'unchecked';

/** One signed appeal as the route hands it over, after core's checkAppeal has passed it. */
export interface AppealInput {
  campaignId: string;
  wallet: string;
  text: string;
  textHash: string;
  signedAt: number;
  signature: string;
}

export interface AppealKey {
  campaignId: string;
  wallet: string;
}

/**
 * One appeal as anyone may see it. Built field by field, with no field for the text, its hash, the signature or the
 * owner's note, so none of them can leave through it (C40).
 */
export interface PublicAppeal {
  filedAt: Date;
  checkStatus: AppealCheckStatus;
  reppoRoute: ReppoRoute | null;
  reppoNote: string | null;
  reppoEvalId: string | null;
  checkedAt: Date | null;
  outcome: AppealOutcome;
  newAction: 'full' | 'partial' | null;
  settledAt: Date | null;
  /** The appeal review's advice, or null while there is none. Advice only: no settlement reads it (C17). */
  review: PublicAppealReview | null;
}

/**
 * What the appeal review graph advised on the appealed decision, as anyone may see it. Both texts were checked as a
 * screening reason is before they were written (C13, C33), and each is one line (C34).
 */
export interface PublicAppealReview {
  advice: AppealAdvice;
  reason: string;
  kind: AppealReviewKind;
  /** The outcome the review's second judge reached, or null when no judge ran or it could not tell. */
  secondAction: Outcome | null;
  /** Whether the reason the wallet was given says only what the record shows, or null when that was not looked at. */
  reasonBacked: boolean | null;
  gap: string | null;
  reviewedAt: Date;
}

/** One review as the worker hands it over, after core's fromAppealReview has passed it. */
export interface AppealReviewRecord {
  advice: AppealAdvice;
  reason: string;
  kind: AppealReviewKind;
  secondAction: Outcome | null;
  reasonBacked: boolean | null;
  gap: string | null;
  /** SERV's id for the run that gave the review, or null when it sent none. Only ownerAppeals returns it. */
  requestId: string | null;
}

/**
 * The appeal takeAppealReview handed out for one call to the review graph, with the decision under appeal as the ask
 * holds it and what the ask kept of the wallet's facts. Nothing of the appeal's own text, hash or signature is in it,
 * so none of them can reach the graph through it (C59).
 */
export interface TakenReview {
  campaignId: string;
  wallet: Address;
  /** Which call this is for the appeal, from 1 to APPEAL_REVIEW_MAX_TRIES. */
  tries: number;
  action: Outcome;
  rule: string;
  reason: string;
  record: Record<string, unknown>;
  /** The first funder as the ask's public facts kept it, or null when it kept none. */
  funder: { address: string; hops: number } | null;
}

/**
 * The appeal takeAppeal handed to one worker, held until leaseUntil, with what the outside check judges: the action
 * and rule that were appealed, and the ask's own action, rule, reason and private record as they stand now. record is
 * null for a decision that kept none, such as a screening that failed.
 */
export interface TakenAppeal {
  campaignId: string;
  wallet: Address;
  attempts: number;
  leaseUntil: Date;
  reppoEvalId: string | null;
  /**
   * True once any worker marked a submit to the outside check as started (markAppealSubmitting). With no reppoEvalId,
   * that submit may have been paid for, so the text must never be submitted again (C23).
   */
  submitStarted: boolean;
  /** How many submits so far ended unclear, each perhaps paid for with no evaluation id to show (countUnclearSubmit). */
  unclearSubmits: number;
  appealedAction: Outcome;
  appealedRule: string;
  action: Outcome;
  rule: string;
  reason: string;
  record: Record<string, unknown> | null;
}

/**
 * One finished outside check as the worker records it. score, decision and confidence are Reppo's own verdict values,
 * each left out or null when Reppo gave none.
 */
export interface AppealCheck {
  evalId: string;
  /** null when Reppo answered and charged but named a route that is not one of the three. */
  route: ReppoRoute | null;
  note: string | null;
  creditsCharged: number;
  /** A whole number from 0 to 100, as ReppoVerdict has it. */
  score?: number | null;
  /** Plain text of 1 to 64 characters. */
  decision?: string | null;
  /** low, medium or high, as ReppoVerdict has it. */
  confidence?: ReppoConfidence | null;
}

export interface AppealSettlement {
  campaignId: string;
  wallet: string;
  outcome: 'reversed' | 'upheld';
  newAction: 'full' | 'partial' | null;
  ownerNote: string | null;
}

export type SettleRefusal =
  | 'no appeal from this wallet'
  | 'the appeal is already settled'
  | 'a reversal needs a new action, full or partial'
  | 'an upheld appeal takes no new action'
  | 'the new action must be more generous than the appealed one'
  | 'the ask changed after the appeal was filed';

/** The ask's slot once the appeal is settled, or why nothing was settled. */
export type SettleAppealResult = { slot: number | null } | { refused: SettleRefusal };

/** One appeal in full, text and owner note included, for the operator's command only. The signature is left out. */
export interface OwnerAppeal {
  campaignId: string;
  wallet: Address;
  text: string;
  textHash: string;
  signedAt: number;
  appealedAction: Outcome;
  appealedRule: string;
  filedAt: Date;
  checkStatus: AppealCheckStatus;
  attempts: number;
  reppoEvalId: string | null;
  reppoRoute: ReppoRoute | null;
  reppoNote: string | null;
  creditsCharged: number | null;
  reppoScore: number | null;
  reppoDecision: string | null;
  reppoConfidence: ReppoConfidence | null;
  /** When a submit to the outside check was marked as started, or null. */
  submitStartedAt: Date | null;
  /** How many submits ended unclear, each perhaps paid for with no evaluation id to show. Never lowered (C56). */
  unclearSubmits: number;
  /** Why the check ended unchecked, in a few fixed words, or null. */
  checkNote: string | null;
  checkedAt: Date | null;
  outcome: AppealOutcome;
  newAction: 'full' | 'partial' | null;
  ownerNote: string | null;
  settledAt: Date | null;
  /** How many calls to the review graph this appeal has caused, at most APPEAL_REVIEW_MAX_TRIES (C66). */
  reviewTries: number;
  review: PublicAppealReview | null;
  reviewRequestId: string | null;
  /** Why the review ended with no advice, in a few fixed words, or null. */
  reviewNote: string | null;
}

/** The public appeal columns as every public read names them, so getAppeal and the ask views read one shape. */
export interface PublicAppealRow {
  appeal_filed_at: unknown;
  appeal_check_status: string | null;
  appeal_reppo_route: string | null;
  appeal_reppo_note: string | null;
  appeal_reppo_eval_id: string | null;
  appeal_checked_at: unknown;
  appeal_outcome: string | null;
  appeal_new_action: string | null;
  appeal_settled_at: unknown;
  appeal_review_advice: string | null;
  appeal_review_reason: string | null;
  appeal_review_kind: string | null;
  appeal_review_second_action: string | null;
  appeal_review_reason_backed: boolean | null;
  appeal_review_gap: string | null;
  appeal_reviewed_at: unknown;
}

interface OwnerRow {
  campaign_id: string;
  wallet: string;
  text: string;
  text_hash: string;
  signed_at: string;
  appealed_action: string;
  appealed_rule: string;
  filed_at: unknown;
  check_status: string;
  attempts: number;
  reppo_eval_id: string | null;
  reppo_route: string | null;
  reppo_note: string | null;
  credits_charged: number | null;
  reppo_score: number | null;
  reppo_decision: string | null;
  reppo_confidence: string | null;
  submit_started_at: unknown;
  unclear_submits: number;
  check_note: string | null;
  checked_at: unknown;
  outcome: string;
  new_action: string | null;
  owner_note: string | null;
  settled_at: unknown;
  review_tries: number;
  review_advice: string | null;
  review_reason: string | null;
  review_kind: string | null;
  review_second_action: string | null;
  review_reason_backed: boolean | null;
  review_gap: string | null;
  review_request_id: string | null;
  review_note: string | null;
  reviewed_at: unknown;
}

function readTime(value: unknown): Date {
  const time = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(time.getTime())) throw new StoreError('the database returned a time that could not be read');
  return time;
}

function readTimeOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : readTime(value);
}

/** The public view from a row naming the public appeal columns, or null when the row holds no appeal. */
export function readPublicAppeal(row: PublicAppealRow): PublicAppeal | null {
  if (row.appeal_filed_at === null || row.appeal_filed_at === undefined) return null;
  return {
    filedAt: readTime(row.appeal_filed_at),
    checkStatus: row.appeal_check_status as AppealCheckStatus,
    reppoRoute: row.appeal_reppo_route as ReppoRoute | null,
    reppoNote: row.appeal_reppo_note,
    reppoEvalId: row.appeal_reppo_eval_id,
    checkedAt: readTimeOrNull(row.appeal_checked_at),
    outcome: row.appeal_outcome as AppealOutcome,
    newAction: row.appeal_new_action as 'full' | 'partial' | null,
    settledAt: readTimeOrNull(row.appeal_settled_at),
    review: readReview(row),
  };
}

// reviewed_at is also set on a review that ended with no advice, so the advice column says whether there is one.
function readReview(row: {
  appeal_review_advice: string | null;
  appeal_review_reason: string | null;
  appeal_review_kind: string | null;
  appeal_review_second_action: string | null;
  appeal_review_reason_backed: boolean | null;
  appeal_review_gap: string | null;
  appeal_reviewed_at: unknown;
}): PublicAppealReview | null {
  if (row.appeal_review_advice === null || row.appeal_review_advice === undefined) return null;
  return {
    advice: row.appeal_review_advice as AppealAdvice,
    reason: row.appeal_review_reason as string,
    kind: row.appeal_review_kind as AppealReviewKind,
    secondAction: row.appeal_review_second_action as Outcome | null,
    reasonBacked: row.appeal_review_reason_backed,
    gap: row.appeal_review_gap,
    reviewedAt: readTime(row.appeal_reviewed_at),
  };
}

function isCampaignId(id: unknown): id is string {
  return typeof id === 'string' && CAMPAIGN_ID.test(id);
}

/**
 * True when the ask still has the decision that was appealed: the same action and the same rule. The one comparison
 * takeAppeal and settleAppeal both judge an appeal's ask by (C11, C17). Pure.
 */
export function sameDecision(appealed: { action: string; rule: string }, ask: { action: string; rule: string }): boolean {
  return appealed.action === ask.action && appealed.rule === ask.rule;
}

/** A waiting appeal as takeAppeal reads it, with its ask's decision as it stands now. */
interface WaitingRow {
  campaign_id: string;
  wallet: string;
  attempts: number;
  reppo_eval_id: string | null;
  submit_started_at: unknown;
  unclear_submits: number;
  filed_at: unknown;
  outcome: string;
  appealed_action: string;
  appealed_rule: string;
  action: string | null;
  rule: string | null;
}

// An ask with no decision at all, one requeued before an appeal stopped that, cannot hold the appealed one.
function holdsAppealedDecision(row: Pick<WaitingRow, 'appealed_action' | 'appealed_rule' | 'action' | 'rule'>): boolean {
  return (
    row.action !== null &&
    row.rule !== null &&
    sameDecision({ action: row.appealed_action, rule: row.appealed_rule }, { action: row.action, rule: row.rule })
  );
}

/**
 * Whether a check has run too long, with the cause it keeps, or null. One that holds an evaluation id was paid for, so
 * no count of tries ends it: it is followed until APPEAL_LOOKUP_MAX_SECONDS after its submit mark, or after its filing
 * when it has no mark, which 010 makes impossible and which can only end the wait sooner (C23, C41). Any other check
 * ends at maxAttempts tries, keeping APPEAL_MAYBE_PAID when a submit may have been charged for (its mark is set, or an
 * unclear submit was counted) and no cause otherwise (C56). takeAppeal and releaseAppeal both judge by this. Pure.
 */
function overdue(
  row: { reppoEvalId: string | null; attempts: number; submitStartedAt: Date | null; unclearSubmits: number; filedAt: Date },
  now: Date,
  maxAttempts: number,
): { cause: string | null } | null {
  if (row.reppoEvalId !== null) {
    const from = row.submitStartedAt ?? row.filedAt;
    return now.getTime() - from.getTime() > APPEAL_LOOKUP_MAX_SECONDS * 1000 ? { cause: APPEAL_LOOKUP_EXPIRED } : null;
  }
  if (row.attempts < maxAttempts) return null;
  return { cause: row.submitStartedAt !== null || row.unclearSubmits > 0 ? APPEAL_MAYBE_PAID : null };
}

/** Why takeAppeal ends a waiting appeal instead of handing it out, with the cause it keeps, or null to hand it out. */
function endOf(row: WaitingRow, now: Date, maxAttempts: number): { cause: string | null } | null {
  // A backstop against writers other than the appeal's own: the owner's reversal changes the ask on purpose and is
  // still checked, and a check that holds an evaluation id was paid for, so this guard never ends it (C11, C17, C23).
  if (row.reppo_eval_id === null && row.outcome !== 'reversed' && !holdsAppealedDecision(row)) return { cause: APPEAL_DECISION_CHANGED };
  const check = {
    reppoEvalId: row.reppo_eval_id,
    attempts: row.attempts,
    submitStartedAt: readTimeOrNull(row.submit_started_at),
    unclearSubmits: row.unclear_submits,
    filedAt: readTime(row.filed_at),
  };
  return overdue(check, now, maxAttempts);
}

function plainOrNull(value: unknown, label: string, most: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > most || !isPlainText(value)) {
    throw new StoreError(`${label} must be null or plain text of 1 to ${most} characters`);
  }
  return value;
}

/**
 * An appeal's text, the outside judge's words and the store's own causes are printed for the operator line by line, so
 * each must be core's plain text and core's one line, the rule the appeal form uses too: no markup, link or format
 * character, and nothing that starts a new line (C34). Throws as plainOrNull does. Not covered: characters that only
 * look like a break, such as a run of spaces, which still print on the one line.
 */
function oneLineOrNull(value: unknown, label: string, most: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > most || !isPlainText(value) || !isOneLine(value)) {
    throw new StoreError(`${label} must be null or one line of plain text of 1 to ${most} characters`);
  }
  return value;
}

// Score and confidence are held to core's ReppoVerdict, the schema the worker read them with, so the store and the
// reader can never disagree on a range (C34, C41). Left out or null is no value.
function scoreOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const parsed = ReppoVerdict.shape.score.safeParse(value);
  if (!parsed.success) throw new StoreError('score must be null or a whole number from 0 to 100');
  return parsed.data;
}

function confidenceOf(value: unknown): ReppoConfidence | null {
  if (value === undefined || value === null) return null;
  const parsed = ReppoVerdict.shape.confidence.safeParse(value);
  if (!parsed.success) throw new StoreError('confidence must be null, low, medium or high');
  return parsed.data;
}

function evalIdOf(value: unknown): string {
  if (typeof value !== 'string' || !EVAL_ID.test(value)) throw new StoreError('an evaluation id is 1 to 64 letters, digits, dashes or underscores');
  return value;
}

function keyOf(key: AppealKey): { campaignId: string | null; wallet: Address } {
  return { campaignId: isCampaignId(key.campaignId) ? key.campaignId : null, wallet: parseAddress(key.wallet) };
}

async function lockCampaign(tx: Queryable, id: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(1005, hashtext($1))', [id]);
}

// bumpDay runs one query on the Db it is given, so the transaction's own connection can stand in for one: the day's
// count is then written, or rolled back, together with the appeal it counts.
function inTransaction(tx: Queryable): Db {
  return {
    query: tx.query,
    transaction: () => Promise.reject(new StoreError('a transaction cannot be opened inside this one')),
    close: async () => undefined,
  };
}

/**
 * The day counter one campaign's share of the appeals counts in: 'appeals:' and the first 32 hex characters of the
 * SHA-256 of the campaign id. Hashed because a counter name holds at most 40 characters and an id up to 128; 128 bits
 * of the hash keep two campaigns from ever sharing one by chance.
 */
export function campaignAppealsCounter(campaignId: string): string {
  return `appeals:${createHash('sha256').update(campaignId, 'utf8').digest('hex').slice(0, 32)}`;
}

/** Whether a wallet may appeal its ask now, or which of addAppeal's refusals it would meet. */
export type AppealStanding = 'open' | 'exists' | 'unknown' | 'undecided' | 'approved';

// addAppeal's own tests of the ask, in its order, for the ask as read and whether it already has an appeal. Both
// addAppeal and appealStanding answer by this one function. Pure.
function standingOf(ask: { status: string; action: string | null; rule: string | null } | undefined, appealed: boolean): AppealStanding {
  if (ask === undefined) return 'unknown';
  if (appealed) return 'exists';
  if ((ask.status !== 'decided' && ask.status !== 'failed') || ask.action === null || ask.rule === null) return 'undecided';
  if (ask.action === 'full') return 'approved';
  return 'open';
}

/**
 * What addAppeal would answer for this wallet's ask, short of the day's counts: 'unknown', 'exists', 'undecided' or
 * 'approved' by addAppeal's own tests (standingOf), and 'open' when none of them refuses. For the API to ask before it
 * spends a chain read on an appeal. One statement: it takes no lock, writes nothing and counts nothing, so addAppeal,
 * under the campaign's lock, stays the authority; 'open' here can still meet 'busy' or a change there. The wallet goes
 * through parseAddress, so any spelling reads the one ask (C1).
 * @throws AddressError from @thuli/core when the wallet is not an address.
 */
export async function appealStanding(db: Db, campaignId: string, wallet: string): Promise<AppealStanding> {
  const canonical = parseAddress(wallet);
  if (!isCampaignId(campaignId)) return 'unknown';
  const [ask] = await db.query<{ status: string; action: string | null; rule: string | null; appealed: boolean }>(
    `SELECT a.status, a.action, a.rule,
            EXISTS (SELECT 1 FROM appeals ap WHERE ap.campaign_id = a.campaign_id AND ap.wallet = a.wallet) AS appealed
       FROM asks a WHERE a.campaign_id = $1 AND a.wallet = $2`,
    [campaignId, canonical],
  );
  return standingOf(ask, ask?.appealed === true);
}

// Thrown inside addAppeal's transaction when the day's appeals across every campaign are used after this campaign's
// share was counted, so the rollback takes that count back too; it never leaves addAppeal.
class AppealDayUsed extends Error {}

/**
 * Files one wallet's signed appeal against its ask's decision. Its signature must already have been checked by core's
 * checkAppeal; this stores it as the wallet's proof. One transaction under the campaign's lock: the ask is read as it
 * stands and its action and rule are kept as what was appealed. Only once the appeal is certain to be queued are the
 * day's counts taken through the store's bumpDay in that same transaction: first the campaign's own share,
 * APPEALS_PER_CAMPAIGN_DAY under campaignAppealsCounter, then APPEALS_DAY_MAX across every campaign under
 * 'campaign-appeals', so one campaign's wallets can never use up the day for all. Both are written with the appeal or
 * not at all (C24, C42).
 * @returns in this order: 'unknown' when the campaign or the ask does not exist; 'exists' when this wallet already
 *   appealed, and the first appeal is left exactly as it was; 'undecided' when the ask is not decided or failed yet;
 *   'approved' when its decision is a full approval; 'busy' when the campaign's share or the day's appeals across every
 *   campaign are used; otherwise 'queued'. A failed ask, the hold an outage leaves, can be appealed like any hold.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when the text is not one line of
 *   plain text of 1 to 1,000 characters (no line break, tab or other control or separator character), textHash is not
 *   appealTextHash of that text, signedAt is not whole seconds from 0, the signature is not 0x and 130 hex characters,
 *   or now is not a valid Date, each before anything is written.
 */
export async function addAppeal(db: Db, appeal: AppealInput, now: Date): Promise<AddAppealResult> {
  const nowAt = instant(now);
  const wallet = parseAddress(appeal.wallet);
  const { text } = appeal;
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_APPEAL_CHARS || !isPlainText(text) || !isOneLine(text)) {
    throw new StoreError(`the appeal text must be one line of plain text of 1 to ${MAX_APPEAL_CHARS} characters`);
  }
  // Rebuilt here rather than trusted, so the stored hash always says exactly what the stored text is (C8).
  if (appeal.textHash !== appealTextHash(text)) throw new StoreError('the text hash must be the SHA-256 of the text as given');
  const signedAt = wholeNumber(appeal.signedAt, 'signedAt', 0, Number.MAX_SAFE_INTEGER);
  if (typeof appeal.signature !== 'string' || !SIGNATURE.test(appeal.signature)) {
    throw new StoreError('a signature is 0x and 130 hex characters');
  }
  if (!isCampaignId(appeal.campaignId)) return 'unknown';
  const campaignId = appeal.campaignId;
  try {
    return await fileAppeal(db, { campaignId, wallet, text, textHash: appeal.textHash, signedAt, signature: appeal.signature }, now, nowAt);
  } catch (error) {
    if (error instanceof AppealDayUsed) return 'busy';
    throw error;
  }
}

// addAppeal's transaction, once its inputs are checked. AppealDayUsed leaves it only as a rollback.
async function fileAppeal(
  db: Db,
  appeal: { campaignId: string; wallet: Address; text: string; textHash: string; signedAt: number; signature: string },
  now: Date,
  nowAt: string,
): Promise<AddAppealResult> {
  const { campaignId, wallet, text, signedAt } = appeal;
  return db.transaction(async (tx) => {
    await lockCampaign(tx, campaignId);
    const [ask] = await tx.query<{ status: string; action: string | null; rule: string | null }>(
      'SELECT status, action, rule FROM asks WHERE campaign_id = $1 AND wallet = $2 FOR UPDATE',
      [campaignId, wallet],
    );
    if (ask === undefined) return 'unknown';
    const [earlier] = await tx.query('SELECT 1 AS found FROM appeals WHERE campaign_id = $1 AND wallet = $2', [campaignId, wallet]);
    const standing = standingOf(ask, earlier !== undefined);
    if (standing !== 'open') return standing;
    if (!(await bumpDay(inTransaction(tx), campaignAppealsCounter(campaignId), APPEALS_PER_CAMPAIGN_DAY, now))) return 'busy';
    if (!(await bumpDay(inTransaction(tx), APPEALS_DAY_COUNTER, APPEALS_DAY_MAX, now))) throw new AppealDayUsed();
    const added = await tx.query(
      `INSERT INTO appeals (campaign_id, wallet, text, text_hash, signed_at, signature, appealed_action, appealed_rule, filed_at,
                            check_status, attempts, outcome)
       VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, $8, $9::timestamptz, 'queued', 0, 'open')
       ON CONFLICT (campaign_id, wallet) DO NOTHING
       RETURNING wallet`,
      [campaignId, wallet, text, appeal.textHash, String(signedAt), appeal.signature, ask.action, ask.rule, nowAt],
    );
    // Under the campaign's lock the appeal was just found absent, so this cannot happen; if it does, the day's count is
    // rolled back with everything else rather than spent on an appeal that was not added.
    if (added.length !== 1) throw new StoreError('the appeal appeared while it was being added');
    return 'queued';
  });
}

/**
 * Hands the oldest ready appeal, from any campaign, to one worker for the outside check: one queued with no retry time
 * or one at or before now, or checking with a lease at or before now. It is marked checking with lease_until now plus
 * leaseSeconds and one more attempt. Ready appeals are read oldest first, one at a time and at most 1,000 a call, each
 * row locked for this transaction and any another taker holds skipped, so two workers never get one appeal and each
 * holds only the one it is judging. In that order, each one that can never be checked ends unchecked, until one can be
 * handed out:
 * - an open appeal with no evaluation id whose ask no longer has the appealed action and rule (sameDecision) ends with
 *   APPEAL_DECISION_CHANGED, a backstop against other writers. The owner's reversal is the appeal's own change and is
 *   still checked, and a check that holds an evaluation id is never ended by this guard (C11, C17, C23);
 * - a check that holds an evaluation id was paid for and is followed whatever its attempts, ending with
 *   APPEAL_LOOKUP_EXPIRED once APPEAL_LOOKUP_MAX_SECONDS have passed since its submit mark (C23);
 * - any other that has already had maxAttempts ends, with APPEAL_MAYBE_PAID when its submit mark is set or an unclear
 *   submit was counted, and no cause otherwise (C41, C56).
 * The appeal handed out is updated in one statement that reads its ask in that same statement. Any evaluation id
 * already noted comes back, so an unfinished evaluation is looked up again, and submitStarted says whether a submit was
 * begun (C23).
 * @returns the appeal taken, or null when none is ready among the appeals this call looked at.
 * @throws StoreError when leaseSeconds is not a whole number from 1 to 86,400, maxAttempts not a whole number from 1
 *   to 100, or now is not a valid Date.
 */
export async function takeAppeal(db: Db, now: Date, leaseSeconds: number, maxAttempts: number): Promise<TakenAppeal | null> {
  wholeNumber(leaseSeconds, 'leaseSeconds', 1, MAX_WAIT_SECONDS);
  wholeNumber(maxAttempts, 'maxAttempts', 1, MAX_ATTEMPTS);
  const nowAt = instant(now);
  const leaseUntil = shifted(now, leaseSeconds);
  return db.transaction(async (tx) => {
    for (let looked = 0; looked < TAKE_LOOK_MAX; looked += 1) {
      const [row] = await tx.query<WaitingRow>(
        `SELECT ap.campaign_id, ap.wallet, ap.attempts, ap.reppo_eval_id, ap.submit_started_at, ap.unclear_submits, ap.filed_at,
                ap.outcome, ap.appealed_action, ap.appealed_rule, a.action, a.rule
           FROM appeals ap
           JOIN asks a ON a.campaign_id = ap.campaign_id AND a.wallet = ap.wallet
          WHERE (ap.check_status = 'queued' AND (ap.retry_at IS NULL OR ap.retry_at <= $1::timestamptz))
             OR (ap.check_status = 'checking' AND ap.lease_until <= $1::timestamptz)
          ORDER BY ap.filed_at, ap.campaign_id, ap.wallet
          LIMIT 1
          FOR UPDATE OF ap SKIP LOCKED`,
        [nowAt],
      );
      if (row === undefined) return null;
      const end = endOf(row, now, maxAttempts);
      if (end !== null) {
        await tx.query(
          `UPDATE appeals
              SET check_status = 'unchecked', lease_until = NULL, retry_at = NULL, checked_at = $3::timestamptz, check_note = $4
            WHERE campaign_id = $1 AND wallet = $2`,
          [row.campaign_id, row.wallet, nowAt, end.cause],
        );
        continue;
      }
      const [taken] = await tx.query<{
        campaign_id: string;
        wallet: string;
        attempts: number;
        lease_until: unknown;
        reppo_eval_id: string | null;
        submit_started: boolean;
        unclear_submits: number;
        appealed_action: string;
        appealed_rule: string;
        action: string;
        rule: string;
        reason: string;
        record: unknown;
      }>(
        `UPDATE appeals SET check_status = 'checking', lease_until = $3::timestamptz, retry_at = NULL, attempts = appeals.attempts + 1
           FROM asks
          WHERE appeals.campaign_id = $1 AND appeals.wallet = $2
            AND asks.campaign_id = appeals.campaign_id AND asks.wallet = appeals.wallet
         RETURNING appeals.campaign_id, appeals.wallet, appeals.attempts, appeals.lease_until, appeals.reppo_eval_id,
                   appeals.submit_started_at IS NOT NULL AS submit_started, appeals.unclear_submits, appeals.appealed_action,
                   appeals.appealed_rule,
                   asks.action, asks.rule, asks.reason, asks.record`,
        [row.campaign_id, row.wallet, leaseUntil],
      );
      if (taken === undefined) throw new StoreError('an appeal was locked for the take and then not found');
      return {
        campaignId: taken.campaign_id,
        wallet: taken.wallet as Address,
        attempts: taken.attempts,
        leaseUntil: readTime(taken.lease_until),
        reppoEvalId: taken.reppo_eval_id,
        submitStarted: taken.submit_started === true,
        unclearSubmits: taken.unclear_submits,
        appealedAction: taken.appealed_action as Outcome,
        appealedRule: taken.appealed_rule,
        action: taken.action as Outcome,
        rule: taken.rule,
        reason: taken.reason,
        record: taken.record === null || taken.record === undefined ? null : (taken.record as Record<string, unknown>),
      };
    }
    return null;
  });
}

/**
 * Gives back an appeal whose outside check could not finish. Unless it has run too long it is queued again, and
 * takeAppeal leaves it be until now plus retryAfterSeconds, so an outage is waited out; any evaluation id stays on it.
 * Too long is takeAppeal's own rule (overdue): one with an evaluation id was paid for and is queued again whatever its
 * tries, ending unchecked with APPEAL_LOOKUP_EXPIRED only a day after its submit (C23); any other ends unchecked at or
 * past maxAttempts, with APPEAL_MAYBE_PAID when its submit mark is set or an unclear submit was counted (C41, C56). One
 * transaction, and only on an appeal that is checking.
 * @param options.refundTry true when the try failed for a reason that was not the appeal's own, such as an outside
 *   service out of credit: the try is handed back in this same transaction, attempts falling by one but never below 0,
 *   and the appeal is judged against maxAttempts as if the try had not been made. The retry wait still applies, so a
 *   refund alone can never make an appeal loop without pause (C41). Left out or false, behaviour is unchanged.
 * @returns 'queued' or 'unchecked', or null when there is no such appeal or it is not checking, changing nothing.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when maxAttempts is not a whole
 *   number from 1 to 100, retryAfterSeconds not a whole number from 0 to 86,400, refundTry is given but is not true or
 *   false, or now is not a valid Date, each before anything is written.
 */
export async function releaseAppeal(
  db: Db,
  key: AppealKey,
  now: Date,
  maxAttempts: number,
  retryAfterSeconds = 0,
  options: { refundTry?: boolean } = {},
): Promise<ReleaseAppealResult | null> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  wholeNumber(maxAttempts, 'maxAttempts', 1, MAX_ATTEMPTS);
  const retryAt = shifted(now, wholeNumber(retryAfterSeconds, 'retryAfterSeconds', 0, MAX_WAIT_SECONDS));
  const refundTry: unknown = options.refundTry;
  if (refundTry !== undefined && typeof refundTry !== 'boolean') throw new StoreError('refundTry must be true or false');
  const refund = refundTry === true ? 1 : 0;
  if (campaignId === null) return null;
  return db.transaction(async (tx): Promise<ReleaseAppealResult | null> => {
    const [row] = await tx.query<{
      attempts: number;
      reppo_eval_id: string | null;
      submit_started_at: unknown;
      unclear_submits: number;
      filed_at: unknown;
    }>(
      `SELECT attempts, reppo_eval_id, submit_started_at, unclear_submits, filed_at FROM appeals
        WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking'
          FOR UPDATE`,
      [campaignId, wallet],
    );
    if (row === undefined) return null;
    const attempts = Math.max(row.attempts - refund, 0);
    const check = {
      reppoEvalId: row.reppo_eval_id,
      attempts,
      submitStartedAt: readTimeOrNull(row.submit_started_at),
      unclearSubmits: row.unclear_submits,
      filedAt: readTime(row.filed_at),
    };
    const end = overdue(check, now, maxAttempts);
    if (end === null) {
      await tx.query(
        `UPDATE appeals SET check_status = 'queued', attempts = $3, lease_until = NULL, retry_at = $4::timestamptz
          WHERE campaign_id = $1 AND wallet = $2`,
        [campaignId, wallet, attempts, retryAt],
      );
      return 'queued';
    }
    await tx.query(
      `UPDATE appeals
          SET check_status = 'unchecked', attempts = $3, lease_until = NULL, retry_at = NULL, checked_at = $4::timestamptz, check_note = $5
        WHERE campaign_id = $1 AND wallet = $2`,
      [campaignId, wallet, attempts, nowAt, end.cause],
    );
    return 'unchecked';
  });
}

/**
 * Marks that a worker is about to submit this appeal to the outside check, before the call. The check charges for
 * every submit and cannot recognise one sent twice, so this mark is the one durable record that a submit may have been
 * paid for, and takeAppeal returns it as submitStarted (C23). It stays for good once an evaluation id is kept or the
 * outcome of the submit is unknown; the only way back is clearAppealSubmitting, after a definite refusal that cannot
 * have charged. Only an appeal that is checking, has no evaluation id and no mark yet is marked, so of two workers
 * holding one appeal after a lease ran out, at most one is told to submit. One statement. now is checked like every
 * caller's time and kept as the mark.
 * @returns true when this call set the mark, so the caller may submit; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when now is not a valid Date.
 */
export async function markAppealSubmitting(db: Db, key: AppealKey, now: Date): Promise<boolean> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals SET submit_started_at = $3::timestamptz
      WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking' AND reppo_eval_id IS NULL AND submit_started_at IS NULL
     RETURNING wallet`,
    [campaignId, wallet, nowAt],
  );
  return rows.length === 1;
}

/**
 * Takes back the submit mark when the outside check answered the submit with a definite refusal before any evaluation
 * existed, one that cannot have charged: out of credit, a bad request, a bad key. Nothing was sent, so a later try may
 * submit again. An ambiguous outcome (no reply, a timeout, a server error) must never call this: the submit may have
 * landed and been paid for, and only the mark stops it being paid for twice (C23). Only for an appeal that is checking,
 * has the mark and has no evaluation id. One statement. now is checked like every caller's time.
 * @returns true when this call cleared the mark; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when now is not a valid Date.
 */
export async function clearAppealSubmitting(db: Db, key: AppealKey, now: Date): Promise<boolean> {
  instant(now);
  const { campaignId, wallet } = keyOf(key);
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals SET submit_started_at = NULL
      WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking' AND reppo_eval_id IS NULL AND submit_started_at IS NOT NULL
     RETURNING wallet`,
    [campaignId, wallet],
  );
  return rows.length === 1;
}

/**
 * Counts one submit to the outside check whose outcome was unclear: the submit mark is set and no evaluation id was
 * kept, so it may have been paid for with nothing to show. Adds 1 to unclear_submits and clears the mark, so the check
 * may be tried again while the worker's limit allows. The count is never lowered, here or anywhere in the store, so it
 * always says how many times the check may have been paid for (C56). For a row with no mark, or one that keeps an
 * evaluation id, nothing changes. One statement: it locks the row and decides from the row as it stands once locked,
 * so of two calls at once on one marked row, exactly one counts. now is checked like every caller's time.
 * @returns counted true and the new count when this call counted; counted false and the count as it stands otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when there is no appeal from this
 *   wallet in this campaign, or now is not a valid Date.
 */
export async function countUnclearSubmit(db: Db, key: AppealKey, now: Date): Promise<{ counted: boolean; unclearSubmits: number }> {
  instant(now);
  const { campaignId, wallet } = keyOf(key);
  if (campaignId === null) throw new StoreError('no appeal from this wallet');
  const [row] = await db.query<{ counted: boolean; unclear_submits: number }>(
    `WITH held AS (
       SELECT campaign_id, wallet, unclear_submits, submit_started_at IS NOT NULL AND reppo_eval_id IS NULL AS unclear
         FROM appeals WHERE campaign_id = $1 AND wallet = $2
          FOR UPDATE
     ),
     bumped AS (
       UPDATE appeals SET unclear_submits = appeals.unclear_submits + 1, submit_started_at = NULL
         FROM held
        WHERE appeals.campaign_id = held.campaign_id AND appeals.wallet = held.wallet AND held.unclear
       RETURNING appeals.unclear_submits
     )
     SELECT EXISTS (SELECT 1 FROM bumped) AS counted,
            COALESCE((SELECT unclear_submits FROM bumped), held.unclear_submits) AS unclear_submits
       FROM held`,
    [campaignId, wallet],
  );
  if (row === undefined) throw new StoreError('no appeal from this wallet');
  return { counted: row.counted === true, unclearSubmits: row.unclear_submits };
}

/**
 * Keeps the evaluation id of an outside check that was submitted but has not finished, on an appeal that is checking,
 * before its result is known. A later try then looks that evaluation up instead of submitting the text again (C23). The
 * same id again is a no-op; a different id is refused, because one appeal is one submission. now is checked like every
 * caller's time. One statement.
 * @returns true when the appeal is checking and holds evalId; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when evalId is not 1 to 64
 *   letters, digits, dashes or underscores, or now is not a valid Date.
 */
export async function noteAppealEval(db: Db, key: AppealKey, evalId: string, now: Date): Promise<boolean> {
  instant(now);
  const { campaignId, wallet } = keyOf(key);
  const id = evalIdOf(evalId);
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals SET reppo_eval_id = $3
      WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking' AND (reppo_eval_id IS NULL OR reppo_eval_id = $3)
     RETURNING wallet`,
    [campaignId, wallet, id],
  );
  return rows.length === 1;
}

/**
 * Records the outside check's result on an appeal that is checking: Reppo's route, its note (already cut by the worker
 * and checked again here like any model text, C13, C34), the evaluation id, the credits it charged, and its score,
 * decision and confidence, which only ownerAppeals returns (C40). A check Reppo charged for is marked checked even when
 * its route is null, one Thuli does not know, so it is never handed out or paid for again (C23). Refused, changing
 * nothing, when a different evaluation id was noted for this appeal. The check is advice: nothing here touches the ask.
 * One statement.
 * @returns true when the appeal was checking and is now checked; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when evalId is malformed, route is
 *   not null, ship, review or block, note is neither null nor one line of plain text of 1 to 280 characters,
 *   creditsCharged is not a whole number from 0, score is not a whole number from 0 to 100, decision is not one line of
 *   plain text of 1 to 64 characters, confidence is not low, medium or high (each of the last three may be null or left
 *   out), or now is not a valid Date, each before anything is written.
 */
export async function recordAppealCheck(db: Db, key: AppealKey, check: AppealCheck, now: Date): Promise<boolean> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  const evalId = evalIdOf(check.evalId);
  if (check.route !== null && !ROUTES.includes(check.route)) throw new StoreError('route must be null, ship, review or block');
  const note = oneLineOrNull(check.note, 'note', MAX_REPPO_NOTE_CHARS);
  const credits = wholeNumber(check.creditsCharged, 'creditsCharged', 0, MAX_INTEGER);
  const score = scoreOf(check.score);
  const decision = oneLineOrNull(check.decision ?? null, 'decision', MAX_REPPO_DECISION_CHARS);
  const confidence = confidenceOf(check.confidence);
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals
        SET check_status = 'checked', lease_until = NULL, retry_at = NULL, reppo_eval_id = $3, reppo_route = $4, reppo_note = $5,
            credits_charged = $6, checked_at = $7::timestamptz, reppo_score = $8, reppo_decision = $9, reppo_confidence = $10
      WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking' AND (reppo_eval_id IS NULL OR reppo_eval_id = $3)
     RETURNING wallet`,
    [campaignId, wallet, evalId, check.route, note, credits, nowAt, score, decision, confidence],
  );
  return rows.length === 1;
}

/**
 * Ends the outside check of an appeal that is checking as unchecked: for a decision that kept no record to send, or
 * for one whose submit may already have been paid for (submitStarted with no evaluation id), which must never be sent
 * again (C23). cause, a few fixed words saying which, is kept as check_note for the owner's view only (C40). The appeal
 * can still be settled. One statement.
 * @returns true when the appeal was checking and is now unchecked; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when cause is neither null nor one
 *   line of plain text of 1 to 120 characters, or now is not a valid Date, each before anything is written.
 */
export async function markAppealUnchecked(db: Db, key: AppealKey, now: Date, cause: string | null = null): Promise<boolean> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  oneLineOrNull(cause, 'cause', MAX_CHECK_NOTE_CHARS);
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals SET check_status = 'unchecked', lease_until = NULL, retry_at = NULL, checked_at = $3::timestamptz, check_note = $4
      WHERE campaign_id = $1 AND wallet = $2 AND check_status = 'checking'
     RETURNING wallet`,
    [campaignId, wallet, nowAt, cause],
  );
  return rows.length === 1;
}

/** A waiting review as takeAppealReview reads it, with its ask's decision as it stands now. */
interface ReviewRow {
  campaign_id: string;
  wallet: string;
  appealed_action: string;
  appealed_rule: string;
  action: string | null;
  rule: string | null;
  has_record: boolean;
}

function funderOf(value: unknown): TakenReview['funder'] {
  if (typeof value !== 'object' || value === null) return null;
  const { address, hops } = value as { address?: unknown; hops?: unknown };
  return typeof address === 'string' && typeof hops === 'number' && Number.isInteger(hops) && hops >= 0 ? { address, hops } : null;
}

/**
 * Hands one appeal out for one call to the appeal review graph, counting the call in the same statement that
 * hands it out, so a worker stopped at any later point has still counted it and no appeal can cause more than
 * APPEAL_REVIEW_MAX_TRIES calls (C66). A second call is handed out only once retryAfterSeconds have passed since the
 * first, so two workers do not both call for one appeal while the first is still out.
 *
 * Appeals that are open, or that the owner upheld, and have no review yet are read oldest first, one at a time and at
 * most 1,000 a call, each row locked for this transaction and any another taker holds skipped. In that order, each one that can never be reviewed ends with no
 * advice and a fixed cause, until one can be handed out: an appeal whose ask kept no record ends with
 * APPEAL_REVIEW_NO_RECORD, and one whose ask no longer has the appealed action and rule with APPEAL_DECISION_CHANGED. An
 * upheld appeal is handed out like an open one: its decision still stands, and the public record carries the second
 * look even when it arrives after the owner settled. A reversed appeal is never handed out: the decision it disputed
 * no longer stands.
 *
 * Before that, at most 100 such appeals whose last allowed call was handed out, never reported back and has passed its
 * wait are ended with APPEAL_REVIEW_NO_ANSWER, so a worker stopped mid-call leaves no review open for ever.
 *
 * Nothing here reads or changes the outside check, the ask or the settlement, and none of them waits for a review.
 * @returns the review to make, or null when none is ready among the appeals this call looked at.
 * @throws StoreError when retryAfterSeconds is not a whole number from 1 to 86,400 or now is not a valid Date.
 */
export async function takeAppealReview(db: Db, now: Date, retryAfterSeconds: number): Promise<TakenReview | null> {
  wholeNumber(retryAfterSeconds, 'retryAfterSeconds', 1, MAX_WAIT_SECONDS);
  const nowAt = instant(now);
  const retryAt = shifted(now, retryAfterSeconds);
  return db.transaction(async (tx) => {
    await tx.query(
      `UPDATE appeals SET review_note = $2, reviewed_at = $1::timestamptz, review_retry_at = NULL
        WHERE (campaign_id, wallet) IN (
          SELECT campaign_id, wallet FROM appeals
           WHERE outcome IN ('open', 'upheld') AND reviewed_at IS NULL AND review_tries >= $3 AND review_retry_at <= $1::timestamptz
           ORDER BY filed_at, campaign_id, wallet
           LIMIT $4
           FOR UPDATE SKIP LOCKED)`,
      [nowAt, APPEAL_REVIEW_NO_ANSWER, APPEAL_REVIEW_MAX_TRIES, REVIEW_SWEEP_MAX],
    );
    for (let looked = 0; looked < TAKE_LOOK_MAX; looked += 1) {
      const [row] = await tx.query<ReviewRow>(
        `SELECT ap.campaign_id, ap.wallet, ap.appealed_action, ap.appealed_rule, a.action, a.rule, a.record IS NOT NULL AS has_record
           FROM appeals ap
           JOIN asks a ON a.campaign_id = ap.campaign_id AND a.wallet = ap.wallet
          WHERE ap.outcome IN ('open', 'upheld') AND ap.reviewed_at IS NULL AND ap.review_tries < $2
            AND (ap.review_retry_at IS NULL OR ap.review_retry_at <= $1::timestamptz)
          ORDER BY ap.filed_at, ap.campaign_id, ap.wallet
          LIMIT 1
          FOR UPDATE OF ap SKIP LOCKED`,
        [nowAt, APPEAL_REVIEW_MAX_TRIES],
      );
      if (row === undefined) return null;
      // No record first: a failed ask has no decision at all, and the plainer cause for it is that nothing was kept.
      const cause = row.has_record !== true ? APPEAL_REVIEW_NO_RECORD : !holdsAppealedDecision(row) ? APPEAL_DECISION_CHANGED : null;
      if (cause !== null) {
        await tx.query(
          `UPDATE appeals SET review_note = $3, reviewed_at = $4::timestamptz, review_retry_at = NULL
            WHERE campaign_id = $1 AND wallet = $2`,
          [row.campaign_id, row.wallet, cause, nowAt],
        );
        continue;
      }
      const [taken] = await tx.query<{
        campaign_id: string;
        wallet: string;
        review_tries: number;
        action: string;
        rule: string;
        reason: string;
        record: unknown;
        funder: unknown;
      }>(
        `UPDATE appeals SET review_tries = appeals.review_tries + 1, review_retry_at = $3::timestamptz
           FROM asks
          WHERE appeals.campaign_id = $1 AND appeals.wallet = $2
            AND asks.campaign_id = appeals.campaign_id AND asks.wallet = appeals.wallet
         RETURNING appeals.campaign_id, appeals.wallet, appeals.review_tries, asks.action, asks.rule, asks.reason, asks.record,
                   asks.facts -> 'funder' AS funder`,
        [row.campaign_id, row.wallet, retryAt],
      );
      if (taken === undefined) throw new StoreError('an appeal was locked for its review and then not found');
      return {
        campaignId: taken.campaign_id,
        wallet: taken.wallet as Address,
        tries: taken.review_tries,
        action: taken.action as Outcome,
        rule: taken.rule,
        reason: taken.reason,
        record: taken.record as Record<string, unknown>,
        funder: funderOf(taken.funder),
      };
    }
    return null;
  });
}

/**
 * Keeps the appeal review's advice on an appeal whose review was handed out and has not ended. The two texts are model
 * text and are checked again here like any other: one line of plain text of 1 to 280 characters (C13, C34). The first
 * review written stands; a second write changes nothing. The appeal must still be open or upheld, as takeAppealReview
 * hands them out: a review whose appeal the owner reversed while the call was out is dropped, since the decision it
 * looked at no longer stands (C66). Advice only: nothing here touches the ask, the outside check or the settlement
 * (C17). One statement.
 * @returns true when the advice was written; false, changing nothing, when there is no such appeal, no call was counted
 *   for it, its review has already ended, or the appeal is no longer open or upheld.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when advice, kind or secondAction
 *   is not one of core's words, reasonBacked is not true, false or null, reason or gap is not one line of plain text of
 *   1 to 280 characters (gap may be null), requestId is neither null nor 1 to 128 letters, digits, dots, colons, dashes
 *   or underscores, or now is not a valid Date, each before anything is written.
 */
export async function recordAppealReview(db: Db, key: AppealKey, review: AppealReviewRecord, now: Date): Promise<boolean> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  if (!(APPEAL_ADVICE as readonly string[]).includes(review.advice)) throw new StoreError('advice must be reverse, uphold or unclear');
  if (!(APPEAL_REVIEW_KINDS as readonly string[]).includes(review.kind)) throw new StoreError('kind must be one of the four review kinds');
  if (review.secondAction !== null && !(OUTCOMES as readonly string[]).includes(review.secondAction)) {
    throw new StoreError('secondAction must be null or an outcome');
  }
  if (review.reasonBacked !== null && typeof review.reasonBacked !== 'boolean') throw new StoreError('reasonBacked must be true, false or null');
  const reason = oneLineOrNull(review.reason, 'reason', MAX_REASON_CHARS);
  if (reason === null) throw new StoreError('reason must be one line of plain text of 1 to 280 characters');
  const gap = oneLineOrNull(review.gap, 'gap', MAX_REASON_CHARS);
  if (review.requestId !== null && (typeof review.requestId !== 'string' || !REQUEST_ID.test(review.requestId))) {
    throw new StoreError('requestId must be null or 1 to 128 letters, digits, dots, colons, dashes or underscores');
  }
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals
        SET review_advice = $3, review_reason = $4, review_kind = $5, review_second_action = $6, review_reason_backed = $7,
            review_gap = $8, review_request_id = $9, reviewed_at = $10::timestamptz, review_retry_at = NULL
      WHERE campaign_id = $1 AND wallet = $2 AND outcome IN ('open', 'upheld') AND reviewed_at IS NULL AND review_tries >= 1
     RETURNING wallet`,
    [campaignId, wallet, review.advice, reason, review.kind, review.secondAction, review.reasonBacked, gap, review.requestId, nowAt],
  );
  return rows.length === 1;
}

/**
 * Ends an appeal's review with no advice and a few fixed words saying why, kept for the owner's view only (C40). For a
 * review that can never be made, or whose last allowed call gave nothing usable. One statement.
 * @returns true when the review had not ended and now has; false, changing nothing, otherwise.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when cause is not one line of
 *   plain text of 1 to 120 characters, or now is not a valid Date, each before anything is written.
 */
export async function endAppealReview(db: Db, key: AppealKey, now: Date, cause: string): Promise<boolean> {
  const nowAt = instant(now);
  const { campaignId, wallet } = keyOf(key);
  if (oneLineOrNull(cause, 'cause', MAX_CHECK_NOTE_CHARS) === null) throw new StoreError('cause must be one line of plain text of 1 to 120 characters');
  if (campaignId === null) return false;
  const rows = await db.query(
    `UPDATE appeals SET review_note = $3, reviewed_at = $4::timestamptz, review_retry_at = NULL
      WHERE campaign_id = $1 AND wallet = $2 AND reviewed_at IS NULL
     RETURNING wallet`,
    [campaignId, wallet, cause, nowAt],
  );
  return rows.length === 1;
}

/** What settleAppeal would do: refuse with a fixed cause, or settle leaving the ask in this slot. */
type SettlePlan =
  | { refused: SettleRefusal }
  | { kind: 'upheld'; slot: number | null }
  | { kind: 'reversed'; newAction: 'full' | 'partial'; share: number; slot: number | null };

/** A settlement's key, outcome and newAction, checked before anything is read or written. */
function settleTerms(settlement: Pick<AppealSettlement, 'campaignId' | 'wallet' | 'outcome' | 'newAction'>) {
  const { campaignId, wallet } = keyOf(settlement);
  const { outcome, newAction } = settlement;
  if (outcome !== 'reversed' && outcome !== 'upheld') throw new StoreError('outcome must be reversed or upheld');
  if (newAction !== null && newAction !== 'full' && newAction !== 'partial') throw new StoreError('newAction must be null, full or partial');
  return { campaignId, wallet, outcome, newAction };
}

// Every rule a settlement is refused by, and the slot it would leave, read inside the caller's transaction under the
// campaign's lock and writing nothing. settleAppeal and settleRefusal both run it, so the dry run answers exactly as
// the settlement does (C11, C17).
async function planSettlement(
  tx: Queryable,
  campaignId: string,
  wallet: Address,
  outcome: 'reversed' | 'upheld',
  newAction: 'full' | 'partial' | null,
): Promise<SettlePlan> {
  const [appeal] = await tx.query<{ outcome: string; appealed_action: string; appealed_rule: string }>(
    'SELECT outcome, appealed_action, appealed_rule FROM appeals WHERE campaign_id = $1 AND wallet = $2 FOR UPDATE',
    [campaignId, wallet],
  );
  if (appeal === undefined) return { refused: 'no appeal from this wallet' };
  if (appeal.outcome !== 'open') return { refused: 'the appeal is already settled' };
  const [ask] = await tx.query<{ action: string | null; rule: string | null; slot: number | null }>(
    'SELECT action, rule, slot FROM asks WHERE campaign_id = $1 AND wallet = $2 FOR UPDATE',
    [campaignId, wallet],
  );
  if (ask === undefined) throw new StoreError('an appeal names an ask that is not there');
  if (outcome === 'upheld') {
    if (newAction !== null) return { refused: 'an upheld appeal takes no new action' };
    return { kind: 'upheld', slot: ask.slot };
  }
  if (newAction === null) return { refused: 'a reversal needs a new action, full or partial' };
  // OUTCOMES runs from most generous to least, so an earlier place is the more generous action.
  if (!(OUTCOMES.indexOf(newAction) < OUTCOMES.indexOf(appeal.appealed_action as Outcome))) {
    return { refused: 'the new action must be more generous than the appealed one' };
  }
  const asAppealed = { appealed_action: appeal.appealed_action, appealed_rule: appeal.appealed_rule, action: ask.action, rule: ask.rule };
  if (!holdsAppealedDecision(asAppealed)) return { refused: 'the ask changed after the appeal was filed' };
  const [terms] = await tx.query<{ max_slots: number; partial_share_bps: number }>(
    'SELECT max_slots, partial_share_bps FROM campaigns WHERE id = $1',
    [campaignId],
  );
  if (terms === undefined) throw new StoreError('an appeal names a campaign that is not there');
  let slot = ask.slot;
  if (slot === null) {
    const [held] = await tx.query<{ taken: number; highest: number }>(
      'SELECT count(slot)::int AS taken, COALESCE(max(slot), 0)::int AS highest FROM asks WHERE campaign_id = $1',
      [campaignId],
    );
    // Numbered past the highest one held, as decideAsk numbers them, and the unique index on slots backs it up.
    if ((held?.taken ?? 0) < terms.max_slots) slot = (held?.highest ?? 0) + 1;
  }
  return { kind: 'reversed', newAction, share: shareFor(newAction, { partialShareBps: terms.partial_share_bps }), slot };
}

/**
 * Settles an open appeal on the campaign owner's word, given today by an operator's command. The only path that changes
 * a decided ask after its screening, and only toward an approval the owner chose (C11); the outside check is advice and
 * is never read here. Works whether or not the check finished. One transaction under the campaign's lock, refusing by
 * the same checks settleRefusal reports.
 * - 'upheld' changes nothing but the appeal.
 * - 'reversed' needs newAction full or partial, more generous than the appealed action, and an ask that still has the
 *   appealed action and rule (sameDecision). The ask's action and share become the new ones (share 10,000 for full,
 *   the campaign's partial share for partial) and it is marked reversed_by_appeal, keeping its rule and reason as the
 *   record of what was appealed; a failed ask becomes decided. An ask with no slot takes the next number while the
 *   campaign has fewer slot holders than max_slots, by decideAsk's rule (C44); an ask that already holds one, a partial
 *   raised to full, keeps it. The next published list then carries it like any slot holder (C27). The appeal is still
 *   handed out for its outside check afterwards; takeAppeal's guard never ends a reversed appeal.
 * @returns the ask's slot after settling, or { refused } with a fixed cause, in which case nothing changes.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when outcome is not reversed or
 *   upheld, newAction is not null, full or partial, ownerNote is neither null nor plain text of 1 to 1,000 characters,
 *   or now is not a valid Date, each before anything is written.
 */
export async function settleAppeal(db: Db, settlement: AppealSettlement, now: Date): Promise<SettleAppealResult> {
  const nowAt = instant(now);
  const { campaignId, wallet, outcome, newAction } = settleTerms(settlement);
  const ownerNote = plainOrNull(settlement.ownerNote, 'ownerNote', MAX_OWNER_NOTE_CHARS);
  if (campaignId === null) return { refused: 'no appeal from this wallet' };
  return db.transaction(async (tx) => {
    await lockCampaign(tx, campaignId);
    const plan = await planSettlement(tx, campaignId, wallet, outcome, newAction);
    if ('refused' in plan) return { refused: plan.refused };
    if (plan.kind === 'upheld') {
      await tx.query(
        `UPDATE appeals SET outcome = 'upheld', owner_note = $3, settled_at = $4::timestamptz
          WHERE campaign_id = $1 AND wallet = $2`,
        [campaignId, wallet, ownerNote, nowAt],
      );
      return { slot: plan.slot };
    }
    await tx.query(
      `UPDATE asks SET status = 'decided', action = $3, share_bps = $4, slot = $5, reversed_by_appeal = true
        WHERE campaign_id = $1 AND wallet = $2`,
      [campaignId, wallet, plan.newAction, plan.share, plan.slot],
    );
    await tx.query(
      `UPDATE appeals SET outcome = 'reversed', new_action = $3, owner_note = $4, settled_at = $5::timestamptz
        WHERE campaign_id = $1 AND wallet = $2`,
      [campaignId, wallet, plan.newAction, ownerNote, nowAt],
    );
    return { slot: plan.slot };
  });
}

/** What settleAppeal would answer now: the fixed cause it would refuse with, or null and the ask's slot after it. */
export interface SettlePreview {
  refused: SettleRefusal | null;
  slot: number | null;
}

/**
 * The operator's dry run of settleAppeal: runs the very checks it settles by (planSettlement), in a transaction under
 * the campaign's lock that writes nothing, so the answer is what settleAppeal would give at that moment. A change to
 * the appeal or the ask between this call and the settlement can still make the two differ.
 * @returns { refused, slot: null } with the cause settleAppeal would refuse with, or { refused: null, slot } with the slot
 *   the ask would hold after settling, null when it would hold none.
 * @throws AddressError from @thuli/core when the wallet is not an address. StoreError when outcome is not reversed or
 *   upheld, or newAction is not null, full or partial.
 */
export async function settleRefusal(
  db: Db,
  settlement: Pick<AppealSettlement, 'campaignId' | 'wallet' | 'outcome' | 'newAction'>,
): Promise<SettlePreview> {
  const { campaignId, wallet, outcome, newAction } = settleTerms(settlement);
  if (campaignId === null) return { refused: 'no appeal from this wallet', slot: null };
  return db.transaction(async (tx): Promise<SettlePreview> => {
    await lockCampaign(tx, campaignId);
    const plan = await planSettlement(tx, campaignId, wallet, outcome, newAction);
    return 'refused' in plan ? { refused: plan.refused, slot: null } : { refused: null, slot: plan.slot };
  });
}

/**
 * The public view of one wallet's appeal, never its text, hash, signature or the owner's note (C40). The wallet goes
 * through parseAddress, so any spelling finds the one appeal (C1).
 * @returns the appeal, or null when there is none.
 * @throws AddressError from @thuli/core when the wallet is not an address.
 */
export async function getAppeal(db: Db, campaignId: string, wallet: string): Promise<PublicAppeal | null> {
  const canonical = parseAddress(wallet);
  if (!isCampaignId(campaignId)) return null;
  const [row] = await db.query<PublicAppealRow>(
    `SELECT filed_at AS appeal_filed_at, check_status AS appeal_check_status, reppo_route AS appeal_reppo_route,
            reppo_note AS appeal_reppo_note, reppo_eval_id AS appeal_reppo_eval_id, checked_at AS appeal_checked_at,
            outcome AS appeal_outcome, new_action AS appeal_new_action, settled_at AS appeal_settled_at,
            review_advice AS appeal_review_advice, review_reason AS appeal_review_reason, review_kind AS appeal_review_kind,
            review_second_action AS appeal_review_second_action, review_reason_backed AS appeal_review_reason_backed,
            review_gap AS appeal_review_gap, reviewed_at AS appeal_reviewed_at
       FROM appeals WHERE campaign_id = $1 AND wallet = $2`,
    [campaignId, canonical],
  );
  return row === undefined ? null : readPublicAppeal(row);
}

/**
 * Every appeal of a campaign in full, oldest first, text, owner note, Reppo's score, decision and confidence, the submit
 * mark and the check's cause included, for the operator's command that lists and settles them. Never for a route or a
 * log (C40), and the signature is not returned even here. At most one row per ask, so at most the campaign's ask cap.
 */
export async function ownerAppeals(db: Db, campaignId: string): Promise<OwnerAppeal[]> {
  if (!isCampaignId(campaignId)) return [];
  const rows = await db.query<OwnerRow>(
    `SELECT campaign_id, wallet, text, text_hash, signed_at::text AS signed_at, appealed_action, appealed_rule, filed_at,
            check_status, attempts, reppo_eval_id, reppo_route, reppo_note, credits_charged, reppo_score, reppo_decision,
            reppo_confidence, submit_started_at, unclear_submits, check_note, checked_at, outcome, new_action, owner_note,
            settled_at, review_tries, review_advice, review_reason, review_kind, review_second_action,
            review_reason_backed, review_gap, review_request_id, review_note, reviewed_at
       FROM appeals WHERE campaign_id = $1
      ORDER BY filed_at, wallet`,
    [campaignId],
  );
  return rows.map((row) => ({
    campaignId: row.campaign_id,
    wallet: row.wallet as Address,
    text: row.text,
    textHash: row.text_hash,
    signedAt: Number(row.signed_at),
    appealedAction: row.appealed_action as Outcome,
    appealedRule: row.appealed_rule,
    filedAt: readTime(row.filed_at),
    checkStatus: row.check_status as AppealCheckStatus,
    attempts: row.attempts,
    reppoEvalId: row.reppo_eval_id,
    reppoRoute: row.reppo_route as ReppoRoute | null,
    reppoNote: row.reppo_note,
    creditsCharged: row.credits_charged,
    reppoScore: row.reppo_score,
    reppoDecision: row.reppo_decision,
    reppoConfidence: row.reppo_confidence as ReppoConfidence | null,
    submitStartedAt: readTimeOrNull(row.submit_started_at),
    unclearSubmits: row.unclear_submits,
    checkNote: row.check_note,
    checkedAt: readTimeOrNull(row.checked_at),
    outcome: row.outcome as AppealOutcome,
    newAction: row.new_action as 'full' | 'partial' | null,
    ownerNote: row.owner_note,
    settledAt: readTimeOrNull(row.settled_at),
    reviewTries: row.review_tries,
    review: readReview({
      appeal_review_advice: row.review_advice,
      appeal_review_reason: row.review_reason,
      appeal_review_kind: row.review_kind,
      appeal_review_second_action: row.review_second_action,
      appeal_review_reason_backed: row.review_reason_backed,
      appeal_review_gap: row.review_gap,
      appeal_reviewed_at: row.reviewed_at,
    }),
    reviewRequestId: row.review_request_id,
    reviewNote: row.review_note,
  }));
}
