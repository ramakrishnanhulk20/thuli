import { z } from 'zod';
import {
  BURST_KEPT_CAUSE,
  computeCeiling,
  computeStart,
  DECISION_RULES,
  decisionFromGraphAnswer,
  FUNDER_KEPT_CAUSE,
  GRAPH_G1,
  GraphVersionError,
  graphVersion,
  holdForReview,
  OutcomeSchema,
  ruleFor,
  SCREEN_MISMATCH_CAUSE,
  SCREEN_OTHER_RECORD_CAUSE,
  SCREEN_PATHS,
  Start,
  toGraphRecord,
  validateDecision,
  VERDICTS,
  type DecisionContext,
  type GraphRecord,
  type ReplayRow,
  type RulebookVersion,
  type ScreenedWallet,
  type ScreenPath,
  type Settings,
} from '@thuli/core';
import type { JsonlCache } from '../chain/jsonlCache.ts';
import { HttpError } from '../http.ts';
import { ServError, type ServReply } from '../serv/client.ts';

// A real reply is well under 2 KB, and the checks read the reply before this cut, so the cut only limits what is kept (C41).
const MAX_STORED_TEXT_CHARS = 8192;
/** The most wallets sent to SERV at once (C41). Measured 6 Nov: no rate limit seen up to 40 v2 and 32 graph calls at once. */
export const MAX_DECIDE_WIDTH = 64;
// One wait per retry, so an ask costs at most 4 calls and a stuck provider cannot hold a lane forever. A wallet gets the
// first ask, a fallback ask when the graph fails, and one second ask, so at most 12 calls in all (C41).
const RETRY_WAITS_MS = [2_000, 8_000, 30_000] as const;
const PROGRESS_EVERY_WALLETS = 500;
// A bad key or a dead provider fails every wallet alike, so this many in a row means stop, not carry on (C11, C41).
export const MAX_UNDECIDED_IN_A_ROW = 25;

export const STALE_ROWS = 'replay rows are stale, rerun the replay';

export const DecisionRecord = z.strictObject({
  wallet: z.string(),
  mode: z.enum(['v3', 'v2']),
  /** True only when a graph call failed and v2 served instead. A burst wallet sent to v2 by design is not a fallback. */
  fallback: z.boolean(),
  /** The graph whose reply this record holds. Absent on records stored before there was a second graph: those are g1's. */
  graphId: z.string().nullable().optional(),
  start: Start,
  ceiling: OutcomeSchema,
  requestId: z.string().nullable(),
  rawText: z.string().max(MAX_STORED_TEXT_CHARS),
  usage: z.strictObject({ inputTokens: z.int().min(0), outputTokens: z.int().min(0) }).nullable(),
  verdict: z.enum(VERDICTS).nullable(),
  modelAction: OutcomeSchema.nullable(),
  modelRule: z.enum(DECISION_RULES).nullable(),
  action: OutcomeSchema,
  shareBps: z.int(),
  rule: z.enum(DECISION_RULES),
  reason: z.string(),
  citedTxs: z.array(z.string()),
  clampedFrom: OutcomeSchema.nullable(),
  accepted: z.boolean(),
  cause: z.string().nullable(),
  /** True when the first answer was refused, so its route was asked again, even if that call failed. */
  secondAsk: z.boolean(),
  /** Why the first answer was refused. Null when there was no second ask. */
  firstCause: z.string().nullable(),
});
export type DecisionRecord = z.infer<typeof DecisionRecord>;

/**
 * The path through the screening graph that a stored answer names. Pure.
 *
 * @returns One of SCREEN_PATHS, or null when the answer names none: every answer from before the sharded graph, a
 * reply that was not JSON, and a path outside the list.
 * @throws RangeError when the path and the record's token use contradict each other. A settled wallet called no model,
 * and a reviewed one did, so a record that says otherwise is not shown as either.
 */
export function answerPath(record: DecisionRecord): ScreenPath | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.rawText);
  } catch {
    return null;
  }
  const named = typeof parsed === 'object' && parsed !== null ? (parsed as { path?: unknown }).path : undefined;
  const path = SCREEN_PATHS.find((name) => name === named) ?? null;
  if (path === null) return null;
  const usedAModel = record.usage !== null && record.usage.inputTokens > 0;
  if ((path === 'settled') === usedAModel) throw new RangeError(`the answer for ${record.wallet} names the path ${path}, which its token use contradicts`);
  return path;
}

export interface DecideDeps {
  viaGraph(record: GraphRecord, wallet: ScreenedWallet): Promise<ServReply>;
  viaV2(record: GraphRecord): Promise<ServReply>;
  sleep(ms: number): Promise<void>;
}

/** SERV answered 402. Nothing more can be decided until the balance is topped up, and a retry would only waste time. */
export class OutOfCredit extends Error {
  override name = 'OutOfCredit';
}

/** MAX_UNDECIDED_IN_A_ROW wallets in a row got no answer, so the rest of the list would fail the same way. */
export class ServDown extends Error {
  override name = 'ServDown';
}

// client.ts lets fetch's own failures through: a dropped line, a timeout, an oversized reply. They carry no status, so
// they take the status-null path. Their text can quote the URL, so it is never copied (C40). Anything else is a bug.
function failedCall(error: unknown): ServError {
  if (error instanceof ServError) return error;
  if (error instanceof HttpError || error instanceof TypeError || error instanceof DOMException) {
    return new ServError('the SERV call did not finish', null, null);
  }
  throw error;
}

function worthRetrying(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

async function withRetries(call: () => Promise<ServReply>, sleep: DecideDeps['sleep']): Promise<ServReply> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const failure = failedCall(error);
      if (failure.status === 402) throw new OutOfCredit('SERV answered 402, so the credit balance has run out');
      const wait = RETRY_WAITS_MS[attempt];
      if (wait === undefined || !worthRetrying(failure.status)) throw failure;
      await sleep(wait);
    }
  }
}

interface Served {
  reply: ServReply;
  mode: 'v3' | 'v2';
  fallback: boolean;
}

async function askV2(record: GraphRecord, deps: DecideDeps, fallback: boolean): Promise<Served | null> {
  try {
    return { reply: await withRetries(() => deps.viaV2(record), deps.sleep), mode: 'v2', fallback };
  } catch (error) {
    if (error instanceof ServError) return null;
    throw error;
  }
}

async function askServ(
  record: GraphRecord,
  wallet: ScreenedWallet,
  deps: DecideDeps,
  mode: 'auto' | 'v2',
): Promise<Served | null> {
  if (mode === 'v2') return askV2(record, deps, false);
  try {
    return { reply: await withRetries(() => deps.viaGraph(record, wallet), deps.sleep), mode: 'v3', fallback: false };
  } catch (error) {
    if (error instanceof GraphVersionError) return askV2(record, deps, false);
    if (error instanceof ServError) return askV2(record, deps, true);
    throw error;
  }
}

// v2 is not the graph: asked to second-guess a graph answer it judged old active wallets as farms. Staying on the route
// keeps the judgement and only re-rolls the wording. The graph already accepted this record, so GraphVersionError
// cannot occur.
async function askSameRoute(
  record: GraphRecord,
  wallet: ScreenedWallet,
  deps: DecideDeps,
  first: Served,
): Promise<Served | null> {
  if (first.mode === 'v2') return askV2(record, deps, first.fallback);
  try {
    return { reply: await withRetries(() => deps.viaGraph(record, wallet), deps.sleep), mode: 'v3', fallback: false };
  } catch (error) {
    if (error instanceof ServError) return null;
    throw error;
  }
}

interface Checked {
  served: Served;
  answer: ReturnType<typeof decisionFromGraphAnswer>;
  result: ReturnType<typeof validateDecision>;
}

function checkAnswer(served: Served, context: DecisionContext, record: GraphRecord): Checked {
  const { reply } = served;
  const answer: Checked['answer'] =
    reply.answerProblem === null
      ? decisionFromGraphAnswer(reply.answer, context.settings, 0)
      : { ok: false, cause: reply.answerProblem };
  // g1 never lets the model name a rule, and v2 does and mislabels, so a good answer could be held for its label alone.
  // Both routes now settle the rule from how the outcome moved the start. A move no rule allows keeps the start rule,
  // which validateDecision refuses (C12, C13). The model's own label stays in answer for the stored modelRule.
  const result = answer.ok
    ? validateDecision({ ...answer.decision, rule: ruleFor(answer.decision.action, record) }, context)
    : holdForReview(answer.cause);
  return { served, answer, result };
}

function addUsage(first: ServReply['usage'], second: ServReply['usage']): ServReply['usage'] {
  if (first === null) return second;
  if (second === null) return first;
  return { inputTokens: first.inputTokens + second.inputTokens, outputTokens: first.outputTokens + second.outputTokens };
}

/** How a reply was asked for. A recheck of a stored reply keeps all of this as it was stored. */
type Asked = Pick<
  DecisionRecord,
  | 'wallet'
  | 'mode'
  | 'fallback'
  | 'graphId'
  | 'start'
  | 'ceiling'
  | 'requestId'
  | 'rawText'
  | 'usage'
  | 'secondAsk'
  | 'firstCause'
>;

// The graph's code and Thuli's own disagreed on this wallet, or the graph answered for another record. Code that
// disagreed once will disagree again and every ask is paid for, so that graph is not asked a second time (C62).
function graphDisagreed(cause: string | undefined): boolean {
  return cause === SCREEN_MISMATCH_CAUSE || cause === SCREEN_OTHER_RECORD_CAUSE;
}

function toRecord(asked: Asked, { answer, result }: Pick<Checked, 'answer' | 'result'>): DecisionRecord {
  return DecisionRecord.parse({
    ...asked,
    verdict: answer.ok ? answer.verdict : null,
    modelAction: answer.ok ? answer.decision.action : null,
    modelRule: answer.ok ? answer.decision.rule : null,
    action: result.decision.action,
    shareBps: result.decision.shareBps,
    rule: result.decision.rule,
    reason: result.decision.reason,
    citedTxs: result.decision.citedTxs,
    clampedFrom: result.decision.clampedFrom ?? null,
    accepted: result.accepted,
    cause: result.cause ?? null,
  });
}

/**
 * Sends one wallet through SERV and checks the answer with the code's rules. A wallet whose record the graph cannot
 * carry goes to v2 (g1 has no field for a burst or a traced funder; thuli-screen carries every record), and a graph
 * call that fails after its retries also goes to v2, marked as a fallback.
 *
 * An answer the checks refuse gets one second ask, so a wallet is not held only because the model wrote a reason too
 * long. A second ask re-rolls the wording, it is not a second opinion, so it stays on its route. The one exception is
 * an answer refused because the graph's own code step disagreed with Thuli's or answered for another record: that
 * graph is not asked again, and the second ask goes to v2, marked as a fallback (C62). The second answer
 * takes the same checks with the same ceiling, so asking again can never pay more than the first ask could (C12, C13).
 * If it is refused too, that refusal stands, and if the call fails the first hold stands (C11). A reply the code
 * replaced with its own start, on a burst or a funder alone, is not asked again, because that outcome is the code's.
 *
 * Returns null when no route gave an answer: nothing was approved for the wallet, and a rerun asks again (C11). Any
 * answer that arrived, however bad, ends in a record, with a failed check holding the wallet (C11, C13). The final
 * action is never above the ceiling (C12).
 *
 * @throws Error when the row's start or ceiling no longer match its facts, before any call.
 * @throws OutOfCredit on a 402 from either route, on either ask.
 */
export async function decideWallet(
  row: ReplayRow,
  settings: Settings,
  deps: DecideDeps,
  mode: 'auto' | 'v2',
): Promise<DecisionRecord | null> {
  const start = computeStart(row.facts, settings);
  const { ceiling } = computeCeiling(row.facts, settings);
  if (start.outcome !== row.start.outcome || start.rule !== row.start.rule || ceiling !== row.ceiling) {
    throw new Error(STALE_ROWS);
  }

  const record = toGraphRecord(row.facts, start);
  const wallet: ScreenedWallet = { facts: row.facts, settings };
  const served = await askServ(record, wallet, deps, mode);
  if (served === null) return null;

  const context: DecisionContext = { facts: row.facts, settings, ceiling, start, toolTxs: [], paidHopsMade: 0 };
  const first = checkAnswer(served, context, record);
  const replaced = first.result.cause === BURST_KEPT_CAUSE || first.result.cause === FUNDER_KEPT_CAUSE;
  const askAgain = !first.result.accepted && !replaced;
  const secondServed = !askAgain
    ? null
    : graphDisagreed(first.result.cause)
      ? await askV2(record, deps, true)
      : await askSameRoute(record, wallet, deps, served);
  const { answer, result, served: kept } = secondServed === null ? first : checkAnswer(secondServed, context, record);
  const { reply } = kept;

  return toRecord(
    {
      wallet: row.wallet,
      mode: kept.mode,
      fallback: kept.fallback,
      graphId: kept.mode === 'v3' ? (reply.graphId ?? null) : null,
      start,
      ceiling,
      requestId: reply.requestId,
      rawText: reply.rawText.slice(0, MAX_STORED_TEXT_CHARS),
      usage: addUsage(served.reply.usage, secondServed?.reply.usage ?? null),
      secondAsk: askAgain,
      firstCause: askAgain ? (first.result.cause ?? null) : null,
    },
    { answer, result },
  );
}

/**
 * True when a stored record holds a model reply that can be checked again: the reply gave a usable answer when it was
 * asked, and its text is neither empty (no route served the wallet) nor at the storage cut, where it may be cut short.
 */
export function hasReplyToRecheck(record: DecisionRecord): boolean {
  return record.modelAction !== null && record.rawText !== '' && record.rawText.length < MAX_STORED_TEXT_CHARS;
}

/**
 * Checks a stored record's own model reply again, on today's row and under the given rulebook, with no call. The reply
 * takes the parse and checks a live answer takes on the record's route: for v3 the translation of the graph the record
 * names (g1 when it names none), and the reply text itself for v2. How it was asked for (route, graph, fallback,
 * request id, usage and the second-ask marks) stays as stored. The result is bound by the same checks and ceiling as a
 * live answer (C12, C13).
 *
 * Returns null when there is no reply to check (hasReplyToRecheck) or the record names a graph Thuli has no
 * translation for, and the caller keeps that record, which holds (C11).
 *
 * @throws RangeError when the row is another wallet's.
 * @throws Error STALE_ROWS when the record's start or ceiling no longer match the row's facts, whatever the record holds.
 */
export function recheckStoredReply(
  record: DecisionRecord,
  row: ReplayRow,
  settings: Settings,
  rulebook: RulebookVersion,
): DecisionRecord | null {
  if (row.wallet !== record.wallet) throw new RangeError('the row is for a different wallet from the record');
  const start = computeStart(row.facts, settings);
  const { ceiling } = computeCeiling(row.facts, settings);
  if (start.outcome !== record.start.outcome || start.rule !== record.start.rule || ceiling !== record.ceiling) {
    throw new Error(STALE_ROWS);
  }
  if (!hasReplyToRecheck(record)) return null;

  const graphRecord = toGraphRecord(row.facts, start);
  // A record stored before there was a second graph names none, and is g1's.
  const version = record.mode === 'v3' ? graphVersion(record.graphId ?? GRAPH_G1.graphId) : null;
  if (version === undefined) return null;
  const translated = version === null ? null : version.toAnswer(record.rawText, graphRecord, { facts: row.facts, settings });
  const reply: ServReply = {
    requestId: record.requestId,
    rawText: record.rawText,
    answer: translated === null ? record.rawText : translated.ok ? translated.answer : null,
    answerProblem: translated === null || translated.ok ? null : translated.cause,
    usage: record.usage,
  };
  const context: DecisionContext = { facts: row.facts, settings, ceiling, start, toolTxs: [], paidHopsMade: 0, rulebook };
  const checked = checkAnswer({ reply, mode: record.mode, fallback: record.fallback }, context, graphRecord);
  const { wallet, mode, fallback, graphId, requestId, rawText, usage, secondAsk, firstCause } = record;
  return toRecord({ wallet, mode, fallback, graphId, start, ceiling, requestId, rawText, usage, secondAsk, firstCause }, checked);
}

function timeLeft(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * Decides every wallet not yet in the cache, up to limit, width at a time, and stores each answer as it lands, so a run
 * can stop at any moment and resume. A wallet with no answer is not stored, so the next run asks again.
 *
 * Any error stops new work and lets running lanes finish, so nothing already paid for is lost, then the first error is
 * rethrown. OutOfCredit and ServDown are the expected ones. The run of undecided wallets is counted across all lanes,
 * in the order they finish, and any stored record resets it. Log lines hold counts only (C40).
 *
 * @returns Counts for this run: decided and undecided among the wallets tried, skipped for those already in the cache.
 * @throws RangeError when width is not from 1 to MAX_DECIDE_WIDTH, or limit is not a whole number, before any call.
 * @throws OutOfCredit on a 402, and ServDown after MAX_UNDECIDED_IN_A_ROW wallets in a row get no answer.
 */
export async function runDecisions(
  rows: ReplayRow[],
  settings: Settings,
  deps: DecideDeps,
  opts: {
    mode: 'auto' | 'v2';
    width: number;
    limit: number | undefined;
    cache: JsonlCache<DecisionRecord>;
    log(line: string): void;
  },
): Promise<{ decided: number; undecided: number; skipped: number }> {
  if (!Number.isInteger(opts.width) || opts.width < 1 || opts.width > MAX_DECIDE_WIDTH) {
    throw new RangeError(`width must be a whole number from 1 to ${MAX_DECIDE_WIDTH}`);
  }
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 0)) {
    throw new RangeError('limit must be a whole number of at least 0');
  }
  const waiting = rows.filter((row) => !opts.cache.has(row.wallet));
  const work = opts.limit === undefined ? waiting : waiting.slice(0, opts.limit);
  const startedAt = performance.now();
  let next = 0;
  let decided = 0;
  let undecided = 0;
  let undecidedInARow = 0;
  const failures: unknown[] = [];

  const lane = async () => {
    while (failures.length === 0 && next < work.length) {
      const row = work[next] as ReplayRow;
      next += 1;
      try {
        const record = await decideWallet(row, settings, deps, opts.mode);
        if (record === null) {
          undecided += 1;
          undecidedInARow += 1;
          if (undecidedInARow === MAX_UNDECIDED_IN_A_ROW) {
            failures.push(new ServDown(`${MAX_UNDECIDED_IN_A_ROW} wallets in a row got no answer from SERV`));
          }
        } else {
          opts.cache.put(row.wallet, record);
          decided += 1;
          undecidedInARow = 0;
        }
      } catch (error) {
        failures.push(error);
        return;
      }
      const finished = decided + undecided;
      if (finished % PROGRESS_EVERY_WALLETS === 0) {
        const left = ((performance.now() - startedAt) / finished) * (work.length - finished);
        const counts = `${finished.toLocaleString('en-US')}/${work.length.toLocaleString('en-US')}`;
        opts.log(`decisions: ${counts}, ${undecided.toLocaleString('en-US')} undecided, about ${timeLeft(left)} left`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.width, work.length) }, lane));

  if (failures.length > 0) throw failures[0];
  return { decided, undecided, skipped: rows.length - waiting.length };
}
