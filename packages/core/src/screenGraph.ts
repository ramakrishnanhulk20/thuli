import { z } from 'zod';
import { inFundingBurst } from './ceiling.ts';
import { DECISION_RULES, NOT_FETCHED_CAUSE } from './decision.ts';
import { ACCOUNT_TYPES, FACT_NAMES, MAX_EVIDENCE_TXS, TxHash, type Facts } from './facts.ts';
import { GRAPH_FUNDER_KINDS, GraphAnswer, toGraphRecord, VERDICTS } from './graph.ts';
import { MALFORMED_HASH_CAUSE } from './hex.ts';
import { OutcomeSchema, type Outcome } from './outcome.ts';
import type { Settings } from './settings.ts';
import { computeStart, FIXED_RULES, type Start } from './start.ts';

const Count = z.int().min(0);

/**
 * The run input of the sharded screening graph: the wallet's facts as numbers, booleans, fixed words and hashes, and
 * the campaign's numbers. It carries no start: the graph's first step is code that works the fixed checks out itself
 * (packages/rulebook/graphs/screen/fixed-checks.mjs), and fromScreenAnswer refuses an answer whose start or ceiling
 * differs from ours (C12). Unlike graph g1's input it has a field for a funding burst and for a traced funder.
 */
export const ScreenInput = z.strictObject({
  record: z.strictObject({
    wallet_age_days: Count.nullable(),
    tx_count: Count.nullable(),
    account_type: z.enum(ACCOUNT_TYPES),
    first_funder_kind: z.enum(GRAPH_FUNDER_KINDS),
    first_funder_claim_wallets: Count.nullable(),
    traced_funder_kind: z.enum(GRAPH_FUNDER_KINDS),
    traced_funder_claim_wallets: Count.nullable(),
    group_size: Count,
    group_same_funder: Count.nullable(),
    group_swept_to_shared_collector: z.boolean(),
    group_links_made_by_wallet: z.boolean(),
    // Exclude-grade evidence for A3. Only the code step reads it; the fact lines the model steps get say
    // group_links_made_by_wallet, for the reason toGraphRecord gives.
    group_authored_evidence: z.boolean(),
    shared_deposit_claimants: Count,
    funding_burst_wallets: Count,
    claim_paid_to_other_address: z.boolean().nullable(),
    evidence_tx_hashes: z.array(TxHash).max(MAX_EVIDENCE_TXS),
    unreadable_facts: z.array(z.enum(FACT_NAMES)).max(FACT_NAMES.length),
  }),
  settings: z.strictObject({
    min_wallet_age_days: Count,
    min_tx_count: Count,
    group_min_size: z.int().min(2),
    funder_fanout_min: z.int().min(2),
    burst_min_wallets: z.int().min(2),
    allow_partial: z.boolean(),
  }),
});

export type ScreenInput = z.infer<typeof ScreenInput>;

/**
 * Builds the screening graph's run input from a wallet's facts and the campaign's settings.
 *
 * @throws ZodError when the facts or settings give an input the graph's schema would refuse, so none is ever sent.
 */
export function toScreenInput(facts: Facts, settings: Settings): ScreenInput {
  const flat = toGraphRecord(facts, computeStart(facts, settings));
  return ScreenInput.parse({
    record: {
      wallet_age_days: flat.wallet_age_days,
      tx_count: flat.tx_count,
      account_type: flat.account_type,
      first_funder_kind: flat.first_funder_kind,
      first_funder_claim_wallets: flat.first_funder_claim_wallets,
      traced_funder_kind: flat.traced_funder_kind,
      traced_funder_claim_wallets: flat.traced_funder_claim_wallets,
      group_size: flat.group_size,
      group_same_funder: flat.group_same_funder,
      group_swept_to_shared_collector: flat.group_swept_to_shared_collector,
      group_links_made_by_wallet: flat.group_links_made_by_wallet,
      group_authored_evidence: facts.group?.authoredEvidence ?? false,
      shared_deposit_claimants: flat.shared_deposit_claimants,
      funding_burst_wallets: flat.funding_burst_wallets,
      claim_paid_to_other_address: flat.claim_paid_to_other_address,
      evidence_tx_hashes: flat.evidence_tx_hashes,
      unreadable_facts: flat.unreadable_facts,
    },
    settings: {
      min_wallet_age_days: settings.minWalletAgeDays,
      min_tx_count: settings.minTxCount,
      group_min_size: settings.groupMinSize,
      funder_fanout_min: settings.funderFanoutMin,
      burst_min_wallets: settings.burstMinWallets,
      allow_partial: settings.allowPartial,
    },
  });
}

/**
 * A short fingerprint of a run input: two 32-bit sums over every value in a fixed order, as 16 hex characters. The
 * graph's code step computes the same sums over the record it was handed (recordCheck in fixed-checks.mjs) and its
 * answer carries them, so an answer worked out from another run's record, or from one reshaped on the way, is refused.
 * Not a seal: whoever can edit the graph's code can copy a fingerprint, and C12 bounds that case, not this.
 */
export function screenRecordCheck(input: ScreenInput): string {
  const r = input.record;
  const s = input.settings;
  const text = [
    r.wallet_age_days,
    r.tx_count,
    r.account_type,
    r.first_funder_kind,
    r.first_funder_claim_wallets,
    r.traced_funder_kind,
    r.traced_funder_claim_wallets,
    r.group_size,
    r.group_same_funder,
    r.group_swept_to_shared_collector,
    r.group_links_made_by_wallet,
    r.group_authored_evidence,
    r.shared_deposit_claimants,
    r.funding_burst_wallets,
    r.claim_paid_to_other_address,
    r.evidence_tx_hashes.join(','),
    r.unreadable_facts.join(','),
    s.min_wallet_age_days,
    s.min_tx_count,
    s.group_min_size,
    s.funder_fanout_min,
    s.burst_min_wallets,
    s.allow_partial,
  ]
    .map(String)
    .join('|');
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b) ^ (b >>> 13);
  }
  const hex = (sum: number): string => (sum >>> 0).toString(16).padStart(8, '0');
  return hex(a) + hex(b);
}

/** Which steps a wallet took through the graph: settled by the code step alone, or one of the two reviews. */
export const SCREEN_PATHS = ['settled', 'review_hold', 'review_reward'] as const;
export type ScreenPath = (typeof SCREEN_PATHS)[number];

/** The screening graph's answer: our own answer shape, then what its code steps worked out, then its own refusal. */
export const ScreenAnswer = z.strictObject({
  verdict: z.enum(VERDICTS),
  action: OutcomeSchema,
  rule: z.enum(DECISION_RULES),
  reason: z.string(),
  cited_tx_hashes: z.array(z.string()),
  start_outcome: OutcomeSchema,
  start_rule: z.enum(FIXED_RULES),
  ceiling: OutcomeSchema,
  path: z.enum(SCREEN_PATHS),
  record_check: z.string(),
  refused: z.string().nullable(),
});

export type ScreenAnswer = z.infer<typeof ScreenAnswer>;

/** The cause when the graph's code step and Thuli's own code disagree on a wallet. The scorecard counts these on their own. */
export const SCREEN_MISMATCH_CAUSE = "the graph's fixed checks gave a different start or ceiling than Thuli's own";

/** The cause when an answer's fingerprint is not the one of the record Thuli sent. */
export const SCREEN_OTHER_RECORD_CAUSE = 'the graph answered for a different record than the one Thuli sent';

const UNREAD_RECORD_CAUSE = 'the graph could not read the record it was sent';
const ANSWER_FORMAT_CAUSE = 'the model reply did not match the answer format';

// The graph's last step names its refusal with one of these words (final-checks.mjs). Each gets the cause the same
// failed check has on the other routes, so the scorecard counts one kind of failure under one text whichever route
// met it. A word not listed here gets one fixed cause: nothing the graph wrote is ever copied into a cause.
const REFUSAL_CAUSES = new Map<string, string>([
  ['bad_input', UNREAD_RECORD_CAUSE],
  ['bad_checks', UNREAD_RECORD_CAUSE],
  ['action_not_allowed', 'the review chose an action the rules do not allow for this wallet'],
  ['bad_verdict', ANSWER_FORMAT_CAUSE],
  ['reason_missing', ANSWER_FORMAT_CAUSE],
  ['reason_too_long', 'the reason was longer than 280 characters'],
  ['reason_not_plain', 'the reason contained a link, markup or control characters'],
  ['reason_bad_hash', MALFORMED_HASH_CAUSE],
  ['bad_citation', 'the answer cited something that is not a transaction hash'],
  ['hash_not_in_record', NOT_FETCHED_CAUSE],
  ['reason_names_other_rule', 'the reason names a different rule than the outcome shows'],
]);

// A real answer is well under 2 KB. Anything far larger is refused before JSON.parse ever sees it (C41).
const MAX_ANSWER_CHARS = 16_384;

/**
 * The transactions a fixed-check start rests on, from the wallet's own fetched evidence. Today that is one
 * transaction, the wallet's first funding, and only when the start reads who funded it: a linked group funded by one
 * source in a short window (A3, A4), a first funder shared with other claim wallets (A5), or a funding burst (A8).
 * Both facts collectors put the first funding transaction first and drop it whenever they drop the funder, so that
 * entry is the only one whose meaning the list's order fixes. No other entry is guessed at, and a start that rests on
 * anything else gets none.
 */
export function startEvidence(facts: Facts, settings: Settings, start: Start): string[] {
  const firstFunding = facts.firstFunder === null ? undefined : facts.evidenceTxs[0];
  if (firstFunding === undefined) return [];
  const together = facts.group?.sameFunderWithinWindow ?? null;
  switch (start.rule) {
    case 'A3':
    case 'A4':
      return together !== null && together >= settings.groupMinSize ? [firstFunding] : [];
    case 'A5':
      return [firstFunding];
    case 'A8':
      return inFundingBurst(facts, settings) ? [firstFunding] : [];
    default:
      return [];
  }
}

/**
 * Reads the screening graph's reply as our answer. The reply is untrusted input (C13): a string must be exactly one
 * JSON object in the ScreenAnswer shape. Its fingerprint must be the one of the record we sent, and the start and the
 * ceiling the graph's code step reports must equal ours, so a graph whose code was edited, or that read another
 * record, can never decide a wallet (C12). A reply the graph's own
 * last step refused is refused here with a fixed cause. Whether the answer itself is acceptable is still
 * validateDecision's check; this function only translates.
 *
 * @param ours The start and ceiling Thuli's own code computed for the same wallet, and screenRecordCheck of the input it sent.
 */
export function fromScreenAnswer(
  raw: unknown,
  ours: { start: Start; ceiling: Outcome; recordCheck: string },
): { ok: true; answer: GraphAnswer; path: ScreenPath } | { ok: false; cause: string } {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_ANSWER_CHARS) return { ok: false, cause: 'the model reply was too long to check' };
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, cause: 'the model reply was not valid JSON' };
    }
  }
  const parsed = ScreenAnswer.safeParse(value);
  if (!parsed.success) return { ok: false, cause: ANSWER_FORMAT_CAUSE };
  const reply = parsed.data;
  if (reply.record_check !== ours.recordCheck) return { ok: false, cause: SCREEN_OTHER_RECORD_CAUSE };
  if (reply.start_outcome !== ours.start.outcome || reply.start_rule !== ours.start.rule || reply.ceiling !== ours.ceiling) {
    return { ok: false, cause: SCREEN_MISMATCH_CAUSE };
  }
  if (reply.refused !== null) {
    return { ok: false, cause: REFUSAL_CAUSES.get(reply.refused) ?? 'the graph refused its own answer' };
  }
  const { verdict, action, rule, reason, cited_tx_hashes } = reply;
  return { ok: true, answer: { verdict, action, rule, reason, cited_tx_hashes }, path: reply.path };
}
