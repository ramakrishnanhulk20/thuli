import { z } from 'zod';
import {
  AppealReviewInput,
  computeCeiling,
  computeStart,
  factsFromRecord,
  fromAppealReview,
  GraphRecord,
  parseAddress,
  toAppealReviewInput,
  type AppealAdvice,
  type AppealReviewKind,
  type Address,
  type Facts,
  type Outcome,
  type Settings,
  type Start,
} from '@thuli/core';
import {
  APPEAL_REVIEW_MAX_TRIES,
  APPEAL_REVIEW_NO_ANSWER,
  endAppealReview,
  getCampaign,
  recordAppealReview,
  takeAppealReview,
  type Db,
  type TakenReview,
} from '@thuli/store';
import { ServError, type ReviewReply } from '../serv/client.ts';
import { campaignSettings } from './facts.ts';
import { checkpoint, type ChainMemory } from './vault.ts';

/**
 * How long an appeal waits between its first review call and its second. It is far above the call's own 120 second
 * timeout and the step's limit, so a second worker can never make the second call while the first is still out.
 */
export const REVIEW_RETRY_SECONDS = 600;

/** Why the review step does nothing, with no appeal review graph named. */
export const NO_REVIEW_GRAPH = 'no SERV_APPEAL_GRAPH_ID is set, so appeals get no review';

/** Every cause a review can end or wait on. Fixed words, so nothing from SERV or the store reaches a log (C40). */
export const REVIEW_CAUSES = Object.freeze({
  unreadable: 'what the decision kept could not be read for a review',
  otherNumbers: "the campaign's numbers are not the ones the decision was made under",
  outOfCredit: 'SERV answered 402: the balance does not cover a review',
  callFailed: 'the call to SERV failed',
  lost: 'the appeal was reversed, or its review had already ended, when its answer arrived',
});

export interface ReviewDeps {
  db: Db;
  now(): Date;
  log(line: string): void;
  memory: ChainMemory;
  /** One call to the appeal review graph, reviewViaGraph in production. It is never called twice for one take. */
  review(input: AppealReviewInput): Promise<ReviewReply>;
}

type Where = { campaignId: string; wallet: Address };

export type ReviewOutcome =
  | { kind: 'idle' }
  | { kind: 'skipped'; reason: string }
  | (Where & { kind: 'reviewed'; advice: AppealAdvice; reviewKind: AppealReviewKind; requestId: string | null })
  /** The first call gave nothing to keep; the store hands the appeal out once more after REVIEW_RETRY_SECONDS. */
  | (Where & { kind: 'waiting'; cause: string })
  | (Where & { kind: 'ended'; cause: string })
  | (Where & { kind: 'dropped'; cause: string });

interface Prepared {
  input: AppealReviewInput;
  start: Start;
  ceiling: Outcome;
  evidenceTxs: readonly string[];
}

/**
 * The graph's input for one appealed decision, with what Thuli's own code gives for the same wallet to check the
 * answer against, or the fixed cause why no review can be made. The wallet's facts are rebuilt from what the decided
 * ask kept. When the start worked out from them under the campaign's numbers today is not the start the record kept,
 * the review would be of another decision than the one appealed, so none is made.
 */
function prepare(taken: TakenReview, settings: Settings): Prepared | { cause: string } {
  const record = GraphRecord.safeParse(taken.record);
  const decision = AppealReviewInput.shape.decision.safeParse({ action: taken.action, rule: taken.rule, reason: taken.reason });
  if (!record.success || !decision.success) return { cause: REVIEW_CAUSES.unreadable };
  let facts: Facts | null;
  try {
    const funder = taken.funder === null ? null : { address: parseAddress(taken.funder.address), hopsTraced: taken.funder.hops };
    facts = factsFromRecord(record.data, funder);
  } catch {
    return { cause: REVIEW_CAUSES.unreadable };
  }
  if (facts === null) return { cause: REVIEW_CAUSES.unreadable };
  const start = computeStart(facts, settings);
  if (start.outcome !== record.data.start_outcome || start.rule !== record.data.start_rule) return { cause: REVIEW_CAUSES.otherNumbers };
  try {
    const input = toAppealReviewInput(facts, settings, decision.data);
    return { input, start, ceiling: computeCeiling(facts, settings).ceiling, evidenceTxs: facts.evidenceTxs };
  } catch {
    return { cause: REVIEW_CAUSES.unreadable };
  }
}

/**
 * One step of the appeal review: takes at most one appeal that is open or was upheld, asks Thuli's appeal review graph about the decision
 * under appeal, and keeps the advice beside the appeal for the campaign's owner.
 *
 * What is sent is the wallet's record, the campaign's numbers and the stored decision. The appeal's text, its hash,
 * its signature and the wallet's address are never read here, so they cannot be sent (C59, C65). The answer is read
 * by fromAppealReview against the start and ceiling worked out here, and only an answer it accepts is kept.
 *
 * Each take counts one call before the call is made, and an appeal is handed out at most APPEAL_REVIEW_MAX_TRIES
 * times, so the call below runs at most that often per appeal, whatever fails and wherever a worker stops (C66). A
 * call that fails, an answer that is refused and a balance that does not cover the call all count. After the last
 * allowed call the review ends with a fixed note and no advice. Nothing here touches the outside check, the ask or
 * the settlement, and none of them waits for this step (C17).
 *
 * @throws StepStopped when the signal is aborted before the call or before the answer is kept; the call stays
 *   counted. Whatever else the store throws.
 */
export async function reviewNext(deps: ReviewDeps, signal?: AbortSignal): Promise<ReviewOutcome> {
  const taken = await takeAppealReview(deps.db, deps.now(), REVIEW_RETRY_SECONDS);
  if (taken === null) return { kind: 'idle' };
  const where: Where = { campaignId: taken.campaignId, wallet: taken.wallet };
  const label = `review ${taken.campaignId} ${taken.wallet}`;

  const end = async (cause: string): Promise<ReviewOutcome> => {
    checkpoint(signal, 'ending the review');
    await endAppealReview(deps.db, where, deps.now(), cause);
    deps.log(`${label}: no review, ${cause}`);
    return { ...where, kind: 'ended', cause };
  };

  const campaign = await getCampaign(deps.db, taken.campaignId);
  if (campaign === null) return end(REVIEW_CAUSES.unreadable);
  let settings: Settings;
  try {
    settings = campaignSettings(campaign);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    return end(REVIEW_CAUSES.unreadable);
  }
  const prepared = prepare(taken, settings);
  if ('cause' in prepared) return end(prepared.cause);

  // A call that gave nothing to keep is tried once more by a later take. After the last allowed call the review ends.
  const nothingKept = async (cause: string, run: string | null): Promise<ReviewOutcome> => {
    const said = `${cause}${run === null ? '' : `, run ${run}`}`;
    if (taken.tries >= APPEAL_REVIEW_MAX_TRIES) {
      checkpoint(signal, 'ending the review');
      await endAppealReview(deps.db, where, deps.now(), APPEAL_REVIEW_NO_ANSWER);
      deps.log(`${label}: no review, ${said}; that was call ${taken.tries} of ${APPEAL_REVIEW_MAX_TRIES}, the last`);
      return { ...where, kind: 'ended', cause: APPEAL_REVIEW_NO_ANSWER };
    }
    deps.log(`${label}: not reviewed, ${said}; one more call after ${REVIEW_RETRY_SECONDS} s`);
    return { ...where, kind: 'waiting', cause };
  };

  checkpoint(signal, 'the review call');
  let reply: ReviewReply;
  try {
    reply = await deps.review(prepared.input);
  } catch (error) {
    if (!(error instanceof ServError)) return nothingKept(REVIEW_CAUSES.callFailed, null);
    // Only the status and the run id are said: SERV's own error text stays out of the log (C40).
    const cause = error.status === 402 ? REVIEW_CAUSES.outOfCredit : REVIEW_CAUSES.callFailed;
    return nothingKept(error.status === null || error.status === 402 ? cause : `${cause} with status ${error.status}`, error.requestId);
  }

  const read = fromAppealReview(reply.rawText, {
    start: prepared.start,
    ceiling: prepared.ceiling,
    evidenceTxs: prepared.evidenceTxs,
    appealed: taken.action,
  });
  if (!read.ok) return nothingKept(read.cause, reply.requestId);

  checkpoint(signal, 'keeping the review');
  const kept = await recordAppealReview(deps.db, where, { ...read.review, requestId: reply.requestId }, deps.now());
  if (!kept) {
    deps.log(`${label}: ${REVIEW_CAUSES.lost}, so it was not kept`);
    return { ...where, kind: 'dropped', cause: REVIEW_CAUSES.lost };
  }
  const tokens = reply.usage === null ? '' : `, ${reply.usage.inputTokens} tokens in and ${reply.usage.outputTokens} out`;
  deps.log(`${label}: advice ${read.review.advice}, decision ${read.review.kind}, run ${reply.requestId ?? 'none'}${tokens}`);
  return { ...where, kind: 'reviewed', advice: read.review.advice, reviewKind: read.review.kind, requestId: reply.requestId };
}
