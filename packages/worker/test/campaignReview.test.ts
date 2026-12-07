// Not covered here: live SERV, the three model steps of the appeal review graph, and whether SERV runs the two script
// files unchanged. The graph is a stand-in that runs this repo's own recheck.mjs and final-advice.mjs on whatever it
// is sent, with fixed words where the model steps would answer, so these tests hold what Thuli sends, what it keeps
// and how often it calls. The store is PGlite in this process. Whether the advice is any good is nobody's test.
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPEAL_REVIEW_NO_ROOM_CAUSE,
  APPEAL_REVIEW_REFUSED_CAUSE,
  AppealReviewAnswer,
  AppealReviewInput,
  appealTextHash,
  computeCeiling,
  computeStart,
  CURRENT_RULEBOOK,
  parseAddress,
  SCREEN_MISMATCH_CAUSE,
  toAppealReviewInput,
  toGraphRecord,
  type Facts,
  type Outcome,
} from '@thuli/core';
import {
  addAppeal,
  addAsk,
  APPEAL_REVIEW_MAX_TRIES,
  APPEAL_REVIEW_NO_ANSWER,
  createCampaign,
  decideAsk,
  endAppealReview,
  getAsk,
  migrate,
  openMemoryDb,
  ownerAppeals,
  settleAppeal,
  takeAsk,
  type CampaignInput,
  type Db,
} from '@thuli/store';
import { script } from '../../core/test/graphFixtures.ts';
import { appealListLines, appealNext, type AppealReppo } from '../src/campaign/appeals.ts';
import { askFactsOf, campaignSettings } from '../src/campaign/facts.ts';
import { runOnce, type WorkerDeps } from '../src/campaign/loop.ts';
import { NO_REVIEW_GRAPH, REVIEW_CAUSES, REVIEW_RETRY_SECONDS, reviewNext, type ReviewDeps } from '../src/campaign/review.ts';
import { emptyChainMemory, StepStopped, type CampaignVault } from '../src/campaign/vault.ts';
import { reviewViaGraph, ServError, type ReviewReply } from '../src/serv/client.ts';

const recheck = await script<(input: unknown) => { result: Record<string, unknown>; case: string }>('appeal', 'recheck.mjs');
const finalAdvice = await script<(input: unknown) => AppealReviewAnswer>('appeal', 'final-advice.mjs');

// Not starting with "review", so the loop's own lines for the campaign are never taken for the review step's.
const CAMPAIGN = 'second-look-campaign';
const NOW = new Date('2026-12-07T12:00:00.000Z');
const SIGNATURE = `0x${'ab'.repeat(65)}`;
const TEXT = 'My wallet is mine alone; please look again. MARKER-7731';
const STORED_REASON = 'In a group of 2 linked wallets that share a first funder, so a person should look.';
const GROUNDS = 'Two wallets sharing one funder is common for a family, and neither swept to a collector.';
const GAP = 'The reason names a sweep the record does not show.';
const SHARES: Record<Outcome, number> = { full: 10_000, partial: 5_000, hold: 0, exclude: 0 };

let db: Db;
let clock: Date;
let lines: string[];

const later = (seconds: number) => {
  clock = new Date(clock.getTime() + seconds * 1000);
};

function terms(): CampaignInput {
  return {
    id: CAMPAIGN,
    name: 'Reviews',
    chain: 84532,
    vault: parseAddress(`0x${'a1'.repeat(20)}`),
    token: parseAddress(`0x${'70'.repeat(20)}`),
    owner: parseAddress(`0x${'0e'.repeat(20)}`),
    agent: parseAddress(`0x${'ad'.repeat(20)}`),
    rewardPerWallet: '1000000',
    perWalletCap: '1000000',
    partialShareBps: 5000,
    maxSlots: 3,
    rulebook: CURRENT_RULEBOOK,
    settings: { groupMinSize: 2, funderFanoutMin: 2 },
    status: 'open',
    opensAt: new Date(NOW.getTime() - 3_600_000),
    closesAt: new Date(NOW.getTime() + 86_400_000),
    createdAt: NOW,
    // No vault block, so a run of the loop leaves the chain alone.
    vaultBlock: null,
  };
}

const SETTINGS = campaignSettings(terms());

// Held under A4 with room above the hold: in a group of two that share a funder. A model judged this one.
const HELD_FACTS: Facts = {
  walletAgeDays: 400,
  txCountAtSnapshot: 50,
  accountType: 'eoa',
  firstFunder: { address: parseAddress(`0x${'f1'.repeat(20)}`), kind: 'wallet', fanoutInList: 2, hopsTraced: 1 },
  group: { size: 2, sameFunderWithinWindow: null, sweptToSharedCollector: false, authoredEvidence: false, linkedByWallet: false },
  sharedDepositAddress: null,
  fundingBurst: null,
  claimPaidToOtherAddress: false,
  evidenceTxs: [`0x${'cd'.repeat(32)}`],
  missing: [],
};

// A contract account: a fixed check holds it and no review step could have moved it.
const CONTRACT_FACTS: Facts = { ...HELD_FACTS, accountType: 'contract', firstFunder: null, group: null };

interface Stored {
  action?: Outcome;
  rule?: string;
  reason?: string;
  record?: Record<string, unknown>;
  askFacts?: Facts;
}

/** One ask decided by hand, as the screening stores it: the record under the start our own code gives, and the public facts. */
async function decided(facts: Facts = HELD_FACTS, stored: Stored = {}): Promise<`0x${string}`> {
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  const start = computeStart(facts, SETTINGS);
  const action = stored.action ?? start.outcome;
  await addAsk(db, { campaignId: CAMPAIGN, wallet, signedAt: Math.floor(clock.getTime() / 1000), signature: SIGNATURE }, clock);
  expect(await takeAsk(db, clock, 300, 10)).toMatchObject({ wallet });
  const placed = await decideAsk(
    db,
    {
      campaignId: CAMPAIGN,
      wallet,
      action,
      shareBps: SHARES[action],
      rule: stored.rule ?? start.rule,
      reason: stored.reason ?? STORED_REASON,
      citedTxs: [],
      notChecked: [],
      facts: askFactsOf(stored.askFacts ?? facts),
      servRequestId: 'run-1',
      record: stored.record ?? (toGraphRecord(facts, start) as Record<string, unknown>),
    },
    clock,
  );
  expect(placed).not.toBeNull();
  later(1);
  return wallet;
}

async function appealed(wallet: string) {
  const appeal = { campaignId: CAMPAIGN, wallet, text: TEXT, textHash: appealTextHash(TEXT), signedAt: Math.floor(clock.getTime() / 1000), signature: SIGNATURE };
  expect(await addAppeal(db, appeal, clock)).toBe('queued');
  later(1);
}

async function heldAndAppealed(facts: Facts = HELD_FACTS, stored: Stored = {}) {
  const wallet = await decided(facts, stored);
  await appealed(wallet);
  return wallet;
}

interface Model {
  second?: string;
  reasonCheck?: string;
  gap?: string | null;
}

/** The graph as the step sees it: the repo's two scripts around fixed words where the model steps would answer. */
function standInGraph(model: Model = {}) {
  const sent: AppealReviewInput[] = [];
  const routes: string[] = [];
  const answers: (Partial<AppealReviewAnswer> | Error | string)[] = [];
  const review = async (input: AppealReviewInput): Promise<ReviewReply> => {
    sent.push(input);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    const { result, case: route } = recheck(input);
    routes.push(route);
    const answer = finalAdvice({
      recheck: result,
      evidence_tx_hashes: input.record.evidence_tx_hashes,
      second_action: route === 'judged' ? (model.second ?? 'partial') : null,
      grounds: route === 'judged' ? GROUNDS : null,
      reason_check: route === 'no_review' ? null : (model.reasonCheck ?? 'backed'),
      gap: model.gap ?? null,
    });
    const rawText = typeof next === 'string' ? next : JSON.stringify({ ...answer, ...next });
    return { requestId: `run-review-${sent.length}`, rawText, usage: { inputTokens: 900, outputTokens: 120 } };
  };
  return { sent, routes, answers, review };
}

const reviewDeps = (review: ReviewDeps['review']): ReviewDeps => ({ db, now: () => clock, log: (line) => lines.push(line), memory: emptyChainMemory(), review });

const owned = async (wallet: string) => (await ownerAppeals(db, CAMPAIGN)).find((one) => one.wallet === parseAddress(wallet));
const shown = async (wallet: string) => (await getAsk(db, CAMPAIGN, wallet))?.appeal?.review;

beforeEach(async () => {
  db = await openMemoryDb();
  await migrate(db);
  clock = NOW;
  lines = [];
  await createCampaign(db, terms());
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await db.close();
});

describe('the appeal review step', () => {
  it('sends the record, the campaign numbers and the stored decision, and nothing of the appeal or the wallet (C59, C65)', async () => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph();
    expect(await reviewNext(reviewDeps(graph.review))).toMatchObject({ kind: 'reviewed', wallet: parseAddress(wallet) });
    expect(graph.sent).toHaveLength(1);
    const input = graph.sent[0];
    expect(Object.keys(input ?? {}).sort()).toEqual(['decision', 'record', 'settings']);
    expect(input).toEqual(toAppealReviewInput(HELD_FACTS, SETTINGS, { action: 'hold', rule: 'A4', reason: STORED_REASON }));
    const wire = JSON.stringify(input).toLowerCase();
    for (const kept of [TEXT, 'MARKER-7731', appealTextHash(TEXT), SIGNATURE, wallet, wallet.slice(2), HELD_FACTS.firstFunder?.address ?? '']) {
      expect(kept).not.toBe('');
      expect(wire).not.toContain(kept.toLowerCase());
    }
  });

  it('keeps the advice of a judged decision beside the appeal, shows it publicly, and logs none of its text (C40)', async () => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph({ second: 'partial', reasonCheck: 'not_backed', gap: GAP });
    expect(await reviewNext(reviewDeps(graph.review))).toEqual({
      kind: 'reviewed',
      campaignId: CAMPAIGN,
      wallet: parseAddress(wallet),
      advice: 'reverse',
      reviewKind: 'judged',
      requestId: 'run-review-1',
    });
    expect(graph.routes).toEqual(['judged']);
    const review = { advice: 'reverse', reason: GROUNDS, kind: 'judged', secondAction: 'partial', reasonBacked: false, gap: GAP, reviewedAt: clock };
    expect(await shown(wallet)).toEqual(review);
    expect(await owned(wallet)).toMatchObject({ reviewTries: 1, review, reviewRequestId: 'run-review-1', reviewNote: null, outcome: 'open' });
    // Advice only: the ask is what it was, and the appeal is still the owner's to settle (C17).
    expect(await getAsk(db, CAMPAIGN, wallet)).toMatchObject({ action: 'hold', rule: 'A4', slot: null });
    expect(lines).toEqual([`review ${CAMPAIGN} ${parseAddress(wallet)}: advice reverse, decision judged, run run-review-1, 900 tokens in and 120 out`]);
    const { lines: listed } = await appealListLines(db, CAMPAIGN);
    expect(listed).toContain('  review (advice only): advice reverse, decision judged, second look partial, reason not backed by the record, run run-review-1');
    expect(listed).toContain(`  review reason: ${JSON.stringify(GROUNDS)}`);
    expect(listed).toContain(`  review gap: ${JSON.stringify(GAP)}`);
    // One review per appeal: the next run finds nothing to do and calls nobody.
    expect(await reviewNext(reviewDeps(graph.review))).toEqual({ kind: 'idle' });
    expect(graph.sent).toHaveLength(1);
  });

  it('reviews a decision a fixed check set without a second judge', async () => {
    expect(computeStart(CONTRACT_FACTS, SETTINGS)).toMatchObject({ outcome: 'hold' });
    const wallet = await heldAndAppealed(CONTRACT_FACTS);
    const graph = standInGraph();
    expect(await reviewNext(reviewDeps(graph.review))).toMatchObject({ kind: 'reviewed', advice: 'uphold', reviewKind: 'fixed_by_code' });
    expect(graph.routes).toEqual(['check_reason']);
    expect(await shown(wallet)).toMatchObject({ advice: 'uphold', kind: 'fixed_by_code', secondAction: null, reasonBacked: true, gap: null });
  });

  const servDown = new ServError('SERV answered with status 503: detail-from-serv', 503, 'run-failed-1');
  const bent = (change: Partial<AppealReviewAnswer>) => change;
  it.each<[string, Partial<AppealReviewAnswer> | Error | string, string]>([
    ['SERV answers with an error', servDown, `${REVIEW_CAUSES.callFailed} with status 503`],
    ['the balance does not cover the call', new ServError('SERV answered with status 402', 402, null), REVIEW_CAUSES.outOfCredit],
    ['the call throws something else', new TypeError('fetch failed: detail-from-serv'), REVIEW_CAUSES.callFailed],
    ['the answer is not JSON', 'detail-from-serv, not JSON', 'the model reply was not valid JSON'],
    ['the answer rests on another start than ours', bent({ start_rule: 'A9', start_outcome: 'full' }), SCREEN_MISMATCH_CAUSE],
    ['the answer names another ceiling than ours', bent({ second_action: 'full', code_allows: 'partial' }), SCREEN_MISMATCH_CAUSE],
    ['the graph refused its own answer', bent({ refused: 'text_not_plain' }), APPEAL_REVIEW_REFUSED_CAUSE],
  ])('C66: calls at most twice for one appeal when %s, then ends the review with no advice', async (_name, failure, cause) => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph();
    graph.answers.push(failure, failure, failure);
    const deps = reviewDeps(graph.review);
    expect(await reviewNext(deps)).toEqual({ kind: 'waiting', campaignId: CAMPAIGN, wallet: parseAddress(wallet), cause });
    expect(await owned(wallet)).toMatchObject({ reviewTries: 1, review: null, reviewNote: null });
    // The second call waits its time: until then a run calls nobody.
    later(REVIEW_RETRY_SECONDS - 1);
    expect(await reviewNext(deps)).toEqual({ kind: 'idle' });
    expect(graph.sent).toHaveLength(1);
    later(2);
    expect(await reviewNext(deps)).toMatchObject({ kind: 'ended', cause: APPEAL_REVIEW_NO_ANSWER });
    expect(await owned(wallet)).toMatchObject({ reviewTries: APPEAL_REVIEW_MAX_TRIES, review: null, reviewNote: APPEAL_REVIEW_NO_ANSWER });
    expect(await shown(wallet)).toBeNull();
    for (const wait of [1, REVIEW_RETRY_SECONDS, 86_400]) {
      later(wait);
      expect(await reviewNext(deps)).toEqual({ kind: 'idle' });
    }
    expect(graph.sent).toHaveLength(APPEAL_REVIEW_MAX_TRIES);
    // Fixed words, a status and a run id reach the log. Nothing SERV wrote does (C40).
    expect(lines.join('\n')).not.toContain('detail-from-serv');
    expect(lines.join('\n')).not.toContain('MARKER-7731');
  });

  it('refuses a reversal the graph let through when our own ceiling leaves no room for it (C65)', async () => {
    // A young wallet in the same group: our code caps it at partial, and the stored decision already pays partial.
    const young: Facts = { ...HELD_FACTS, walletAgeDays: 3 };
    expect(computeCeiling(young, SETTINGS).ceiling).toBe('partial');
    const wallet = await heldAndAppealed(young, { action: 'partial', rule: 'B2' });
    const graph = standInGraph();
    graph.answers.push({ advice: 'reverse' });
    expect(await reviewNext(reviewDeps(graph.review))).toMatchObject({ kind: 'waiting', cause: APPEAL_REVIEW_NO_ROOM_CAUSE });
    expect(await shown(wallet)).toBeNull();
  });

  it('keeps a good second answer after a failed first call', async () => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph({ second: 'hold' });
    graph.answers.push(servDown);
    const deps = reviewDeps(graph.review);
    expect(await reviewNext(deps)).toMatchObject({ kind: 'waiting' });
    later(REVIEW_RETRY_SECONDS + 1);
    expect(await reviewNext(deps)).toMatchObject({ kind: 'reviewed', advice: 'uphold', requestId: 'run-review-2' });
    expect(await owned(wallet)).toMatchObject({ reviewTries: 2, review: { advice: 'uphold', secondAction: 'hold', reasonBacked: true } });
    expect(lines[0]).toBe(`review ${CAMPAIGN} ${parseAddress(wallet)}: not reviewed, ${REVIEW_CAUSES.callFailed} with status 503, run run-failed-1; one more call after ${REVIEW_RETRY_SECONDS} s`);
  });

  it.each<[string, Stored, string]>([
    ['the kept record is not a record', { record: { wallet_age_days: 'old' } }, REVIEW_CAUSES.unreadable],
    ['the record names a funder the ask did not keep', { askFacts: { ...HELD_FACTS, firstFunder: null } }, REVIEW_CAUSES.unreadable],
    [
      "the record's start is not what the campaign's numbers give today",
      { record: toGraphRecord(HELD_FACTS, { outcome: 'full', rule: 'A9' }) as Record<string, unknown> },
      REVIEW_CAUSES.otherNumbers,
    ],
  ])('ends the review with no call when %s', async (_name, stored, cause) => {
    const wallet = await heldAndAppealed(HELD_FACTS, { action: 'hold', rule: 'A4', ...stored });
    const graph = standInGraph();
    expect(await reviewNext(reviewDeps(graph.review))).toEqual({ kind: 'ended', campaignId: CAMPAIGN, wallet: parseAddress(wallet), cause });
    expect(graph.sent).toHaveLength(0);
    expect(await owned(wallet)).toMatchObject({ review: null, reviewNote: cause });
    expect(await shown(wallet)).toBeNull();
    later(REVIEW_RETRY_SECONDS + 1);
    expect(await reviewNext(reviewDeps(graph.review))).toEqual({ kind: 'idle' });
  });

  it('makes no call once the step is told to stop, and the take still counts (C41, C66)', async () => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph();
    const stop = new AbortController();
    stop.abort();
    await expect(reviewNext(reviewDeps(graph.review), stop.signal)).rejects.toBeInstanceOf(StepStopped);
    expect(graph.sent).toHaveLength(0);
    expect(await owned(wallet)).toMatchObject({ reviewTries: 1, review: null, reviewNote: null });
  });

  it('drops an answer that arrives after the review has ended', async () => {
    const wallet = await heldAndAppealed();
    const graph = standInGraph();
    const key = { campaignId: CAMPAIGN, wallet };
    const lateReview: ReviewDeps['review'] = async (input) => {
      expect(await endAppealReview(db, key, clock, 'ended while the call was out')).toBe(true);
      return graph.review(input);
    };
    expect(await reviewNext(reviewDeps(lateReview))).toMatchObject({ kind: 'dropped', cause: REVIEW_CAUSES.lost });
    expect(await owned(wallet)).toMatchObject({ review: null, reviewNote: 'ended while the call was out' });
  });
});

describe('the review step in the loop', () => {
  const chainless = {} as CampaignVault;

  function workerDeps(extra: Pick<WorkerDeps, 'appeals' | 'reviews'> = {}): WorkerDeps {
    return {
      db,
      facts: async () => {
        throw new Error('no facts are read in these runs');
      },
      usedOnBase: async () => false,
      accountState: async () => ({ nonce: 1, code: '0x' }),
      serv: { viaGraph: async () => Promise.reject(new Error('no SERV')), viaV2: async () => Promise.reject(new Error('no SERV')), sleep: async () => undefined },
      chain: chainless,
      factory: parseAddress(`0x${'fa'.repeat(20)}`),
      now: () => clock,
      log: (line) => lines.push(line),
      memory: emptyChainMemory(),
      ...extra,
    };
  }

  it('skips the step with one logged reason when no review graph is named, and counts no call', async () => {
    const wallet = await heldAndAppealed();
    const worker = workerDeps();
    for (let run = 0; run < 3; run += 1) {
      expect((await runOnce(worker)).review).toEqual({ kind: 'skipped', reason: NO_REVIEW_GRAPH });
    }
    expect(lines.filter((line) => line.startsWith('review'))).toEqual([`review: waiting, ${NO_REVIEW_GRAPH}`]);
    expect(await owned(wallet)).toMatchObject({ reviewTries: 0, review: null });
  });

  it('C66: a review that fails blocks neither the outside check nor the settlement', async () => {
    const wallet = await heldAndAppealed();
    const reppo: AppealReppo = {
      submit: async () => 'eval_1',
      lookUp: async (id) => ({ id, status: 'COMPLETED', creditsCharged: 440, verdict: { score: 78, decision: 'accept', confidence: 'high', route: 'ship', reason: 'The hold follows the stated facts.' } }),
    };
    const graph = standInGraph();
    graph.answers.push(new ServError('SERV answered with status 500', 500, null), new ServError('SERV answered with status 500', 500, null));
    const worker = workerDeps({ appeals: { reppo, spend: { credits: 0 } }, reviews: { review: graph.review } });
    const first = await runOnce(worker);
    expect(first.appeal).toMatchObject({ kind: 'checked', route: 'ship' });
    expect(first.review).toMatchObject({ kind: 'waiting' });
    expect(await owned(wallet)).toMatchObject({ checkStatus: 'checked', review: null });
    const settled = await settleAppeal(db, { campaignId: CAMPAIGN, wallet, outcome: 'upheld', newAction: null, ownerNote: null }, clock);
    expect(settled).toEqual({ slot: null });
    expect(await owned(wallet)).toMatchObject({ outcome: 'upheld', review: null });
    // An upheld decision still stands, so the one remaining call is made, and no third after it.
    later(REVIEW_RETRY_SECONDS + 1);
    expect((await runOnce(worker)).review).toMatchObject({ kind: 'ended' });
    later(REVIEW_RETRY_SECONDS + 1);
    expect((await runOnce(worker)).review).toEqual({ kind: 'idle' });
    expect(graph.sent).toHaveLength(2);
    expect(await owned(wallet)).toMatchObject({ outcome: 'upheld', review: null });
  });

  it('reviews one appeal per run, after the appeal step, without the outside check', async () => {
    const first = await heldAndAppealed();
    const second = await heldAndAppealed();
    const graph = standInGraph();
    const worker = workerDeps({ reviews: { review: graph.review } });
    const report = await runOnce(worker);
    expect(report.appeal).toMatchObject({ kind: 'skipped' });
    expect(report.review).toMatchObject({ kind: 'reviewed', wallet: parseAddress(first) });
    expect((await runOnce(worker)).review).toMatchObject({ kind: 'reviewed', wallet: parseAddress(second) });
    expect((await runOnce(worker)).review).toEqual({ kind: 'idle' });
    expect(await appealNext({ ...worker, reppo: { submit: async () => 'eval_9', lookUp: async () => Promise.reject(new Error('unused')) }, spend: { credits: 0 } })).toMatchObject({
      wallet: parseAddress(first),
    });
  });
});

describe('the real client on the appeal review graph', () => {
  const GRAPH = 'gr_1234567890abcdef';
  const conn = { baseUrl: 'https://serv.example.org/v1', apiKey: 'serv-key-not-real-0123456789', graphId: GRAPH };
  const input = toAppealReviewInput(HELD_FACTS, SETTINGS, { action: 'hold', rule: 'A4', reason: STORED_REASON });

  function stubFetch(body: unknown, status = 200) {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'x-openserv-request-id': 'run-77' } }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('posts the input as the whole request and hands the reply back unread', async () => {
    const fetchMock = stubFetch({ id: 'resp_1', output: [], output_text: '{"advice":"uphold"}', usage: { input_tokens: 10, output_tokens: 4 } });
    expect(await reviewViaGraph(input, conn)).toEqual({ requestId: 'run-77', rawText: '{"advice":"uphold"}', usage: { inputTokens: 10, outputTokens: 4 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://serv.example.org/v1/responses');
    const sent = JSON.parse(String(init?.body)) as { model: string; instructions: string };
    expect(Object.keys(sent).sort()).toEqual(['instructions', 'model']);
    expect(sent.model).toBe(GRAPH);
    expect(JSON.parse(sent.instructions)).toEqual(input);
  });

  it('sends nothing for an input that is not the graph input, and refuses a reply that asks for a tool', async () => {
    const fetchMock = stubFetch({ id: 'resp_2', output: [{ type: 'function_call', name: 'lookup' }] });
    await expect(reviewViaGraph({ ...input, appeal_text: TEXT } as unknown as AppealReviewInput, conn)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(reviewViaGraph(input, conn)).rejects.toBeInstanceOf(ServError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a status that is not 2xx with the status and the run id, as the step reads them', async () => {
    stubFetch({ error: { message: 'insufficient balance' } }, 402);
    await expect(reviewViaGraph(input, conn)).rejects.toMatchObject({ name: 'ServError', status: 402, requestId: 'run-77' });
  });
});
