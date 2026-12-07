import { z } from 'zod';
import type { Address } from './address.ts';
import { APPEAL_ADVICE, isOneLine, isPlainText, type AppealAdvice } from './appeal.ts';
import { DECISION_RULES, MAX_REASON_CHARS, type FinalDecision } from './decision.ts';
import { Facts } from './facts.ts';
import type { GraphRecord } from './graph.ts';
import { reasonHashes } from './hex.ts';
import { OUTCOMES, OutcomeSchema, type Outcome } from './outcome.ts';
import { SCREEN_MISMATCH_CAUSE, ScreenInput, toScreenInput } from './screenGraph.ts';
import type { Settings } from './settings.ts';
import { FIXED_RULES, type Start } from './start.ts';

/**
 * The appeal review graph "thuli-appeal-review", on SERV as gr_60b9736bad91274e (packages/rulebook/graphs/appeal). A
 * graph on SERV can be overwritten in place and keeps its id, so the id proves nothing by itself: fromAppealReview
 * checks every answer against Thuli's own start and ceiling (C65). It is not a screening graph, so graphVersion has
 * no entry for it and a wallet is never screened on it.
 */
export const GRAPH_APPEAL_REVIEW = Object.freeze({ graphId: 'gr_60b9736bad91274e', name: 'thuli-appeal-review' });

/**
 * The run input of the appeal review graph: the screening graph's input for the same wallet, and the decision under
 * appeal as it was stored. The appellant's own words are not part of it and never reach a model (C35); the graph
 * reviews the decision, not the appeal.
 */
export const AppealReviewInput = z.strictObject({
  record: ScreenInput.shape.record,
  settings: ScreenInput.shape.settings,
  decision: z.strictObject({
    action: OutcomeSchema,
    rule: z.enum(DECISION_RULES),
    reason: z.string().max(MAX_REASON_CHARS),
  }),
});

export type AppealReviewInput = z.infer<typeof AppealReviewInput>;

/**
 * Builds the appeal review graph's run input from the wallet's facts as they were screened and the stored decision.
 *
 * @throws ZodError when the facts, the settings or the decision give an input the graph's schema would refuse.
 */
export function toAppealReviewInput(
  facts: Facts,
  settings: Settings,
  decision: Pick<FinalDecision, 'action' | 'rule' | 'reason'>,
): AppealReviewInput {
  return AppealReviewInput.parse({
    ...toScreenInput(facts, settings),
    decision: { action: decision.action, rule: decision.rule, reason: decision.reason },
  });
}

/**
 * The facts the fixed checks read, rebuilt from the flat record a decided ask kept, for a review made after the
 * screening. The record holds every such fact but two. The first funder's address and hop count are not in it, so the
 * caller hands them over from what the ask kept beside it; no check reads either. Whether the group's evidence is
 * exclude-grade is not in it: check A3 is the only one that reads that, and A3 alone gives the exclude ceiling, so it
 * was true exactly when the kept start is A3, and where it was true without A3 firing no check could see it.
 *
 * A caller must compare computeStart on the result with the record's own start before using it. A difference means
 * the campaign's numbers are not the ones the decision was made under, and nothing should be reviewed.
 *
 * Returns null when the record names a first funder and none was handed over, or the other way round.
 *
 * @throws ZodError when the record and the funder together give facts the schema refuses.
 */
export function factsFromRecord(record: GraphRecord, funder: { address: Address; hopsTraced: number } | null): Facts | null {
  if ((record.first_funder_kind === 'none') !== (funder === null)) return null;
  const noGroup =
    record.group_size === 0 &&
    record.group_same_funder === null &&
    !record.group_swept_to_shared_collector &&
    !record.group_links_made_by_wallet;
  return Facts.parse({
    walletAgeDays: record.wallet_age_days,
    txCountAtSnapshot: record.tx_count,
    accountType: record.account_type,
    firstFunder:
      funder === null
        ? null
        : { address: funder.address, kind: record.first_funder_kind, fanoutInList: record.first_funder_claim_wallets, hopsTraced: funder.hopsTraced },
    group: noGroup
      ? null
      : {
          size: record.group_size,
          sameFunderWithinWindow: record.group_same_funder,
          sweptToSharedCollector: record.group_swept_to_shared_collector,
          authoredEvidence: record.start_rule === 'A3',
          linkedByWallet: record.group_links_made_by_wallet,
        },
    sharedDepositAddress: record.shared_deposit_claimants === 0 ? null : { sharedWithClaimants: record.shared_deposit_claimants },
    fundingBurst: record.funding_burst_wallets === 0 ? null : { wallets: record.funding_burst_wallets },
    claimPaidToOtherAddress: record.claim_paid_to_other_address,
    evidenceTxs: record.evidence_tx_hashes,
    missing: record.unreadable_facts,
  });
}

/**
 * What kind of decision the review found: one a fixed check set and no model could move, one a model judged, a hold
 * that came from a screening failing its own checks, or one that does not follow from the rules at all.
 */
export const APPEAL_REVIEW_KINDS = ['fixed_by_code', 'judged', 'held_on_doubt', 'inconsistent'] as const;
export type AppealReviewKind = (typeof APPEAL_REVIEW_KINDS)[number];

export const AppealReviewAnswer = z.strictObject({
  advice: z.enum(APPEAL_ADVICE),
  reason: z.string(),
  kind: z.enum(APPEAL_REVIEW_KINDS),
  start_outcome: OutcomeSchema,
  start_rule: z.enum(FIXED_RULES),
  code_allows: OutcomeSchema,
  second_action: OutcomeSchema.nullable(),
  reason_backed: z.boolean().nullable(),
  gap: z.string().nullable(),
  refused: z.string().nullable(),
});

export type AppealReviewAnswer = z.infer<typeof AppealReviewAnswer>;

export interface AppealReview {
  advice: AppealAdvice;
  reason: string;
  kind: AppealReviewKind;
  /** The outcome the second judge reached on a judged decision, or null when no judge ran or it could not tell. */
  secondAction: Outcome | null;
  /** Whether the reason the wallet was given says only what the record shows, or null when that was not looked at. */
  reasonBacked: boolean | null;
  gap: string | null;
}

/** The one cause for a review whose own last step refused it. Nothing the graph wrote is copied into a cause. */
export const APPEAL_REVIEW_REFUSED_CAUSE = 'the appeal review refused its own answer';

/** The cause for a review that speaks of more than Thuli's own ceiling gives the wallet. */
export const APPEAL_REVIEW_NO_ROOM_CAUSE = "the appeal review advised more than Thuli's own ceiling allows";

const TEXT_CAUSE = 'the appeal review wrote a text that is not plain, is too long or cites a transaction Thuli did not fetch';

// A real answer is well under 2 KB. Anything far larger is refused before JSON.parse ever sees it (C41).
const MAX_ANSWER_CHARS = 16_384;

// One rule for every text of the review that an owner will read: the checks a screening reason gets (C13, C33), and one
// line, as the store asks of Reppo's note (C34).
function showable(text: string, fetched: ReadonlySet<string>): boolean {
  if (text.trim() === '' || text.length > MAX_REASON_CHARS || !isPlainText(text) || !isOneLine(text)) return false;
  const named = reasonHashes(text);
  return named.ok && named.hashes.every((hash) => fetched.has(hash));
}

/**
 * Reads the appeal review graph's reply. The reply is untrusted input (C13): a string must be exactly one JSON object in
 * the AppealReviewAnswer shape, the start and ceiling its code step reports must equal ours (C12), and its texts must
 * pass the checks a screening reason passes. A reversal is read only when our own ceiling leaves room above the
 * appealed action, and a second judge's outcome only when it is inside that ceiling, whatever the graph's last step
 * let through (C65). The result is advice only: nothing here returns an action to apply, and settleAppeal never reads
 * it (C17).
 *
 * @param ours The start and ceiling Thuli's own code computed for the wallet, the hashes fetched for it, and the
 *   action under appeal.
 */
export function fromAppealReview(
  raw: unknown,
  ours: { start: Start; ceiling: Outcome; evidenceTxs: readonly string[]; appealed: Outcome },
): { ok: true; review: AppealReview } | { ok: false; cause: string } {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_ANSWER_CHARS) return { ok: false, cause: 'the model reply was too long to check' };
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, cause: 'the model reply was not valid JSON' };
    }
  }
  const parsed = AppealReviewAnswer.safeParse(value);
  if (!parsed.success) return { ok: false, cause: 'the model reply did not match the answer format' };
  const reply = parsed.data;
  if (reply.start_outcome !== ours.start.outcome || reply.start_rule !== ours.start.rule || reply.code_allows !== ours.ceiling) {
    return { ok: false, cause: SCREEN_MISMATCH_CAUSE };
  }
  if (reply.refused !== null) return { ok: false, cause: APPEAL_REVIEW_REFUSED_CAUSE };
  const above = (a: Outcome, b: Outcome) => OUTCOMES.indexOf(a) < OUTCOMES.indexOf(b);
  if (
    (reply.advice === 'reverse' && !above(ours.ceiling, ours.appealed)) ||
    (reply.second_action !== null && above(reply.second_action, ours.ceiling))
  ) {
    return { ok: false, cause: APPEAL_REVIEW_NO_ROOM_CAUSE };
  }
  const fetched = new Set(ours.evidenceTxs.map((hash) => hash.toLowerCase()));
  if (!showable(reply.reason, fetched) || (reply.gap !== null && !showable(reply.gap, fetched))) {
    return { ok: false, cause: TEXT_CAUSE };
  }
  return {
    ok: true,
    review: {
      advice: reply.advice,
      reason: reply.reason,
      kind: reply.kind,
      secondAction: reply.second_action,
      reasonBacked: reply.reason_backed,
      gap: reply.gap,
    },
  };
}
