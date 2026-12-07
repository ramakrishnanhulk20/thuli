// Proves, against the two live SERV graphs, that each runs the code in this repo and that Thuli refuses it when it
// does not. Six parts, each printed in plain lines. The first three are the screening graph, thuli-screen:
//   1. Wallets the graph's code settles alone: the live answer must equal, field for field, what the two script files
//      in packages/rulebook/graphs/screen give here for the same wallet. No model runs on these, so they cost nothing.
//   2. Wallets a model step reviews: the code-made part of the live answer (start, ceiling, path, fingerprint) must
//      equal ours, and the whole answer must pass the checks every live decision takes.
//   3. Two answers Thuli must refuse, built from the live answers of part 1: one rewritten to pay more than our own
//      code allows, and one that belongs to another wallet.
// The last three are the appeal review graph, thuli-appeal-review, which gives a campaign's owner a second look at
// a decision under appeal:
//   4. Six appealed decisions. Three need no model (a decision code settled with a reason code wrote, a hold that
//      came from a failed screening, and a decision the rules cannot give): the live advice must equal, field for
//      field, what the two script files in packages/rulebook/graphs/appeal give here. Three reach a model step: the
//      code-made part must equal ours and the advice must pass the checks every kept review takes.
//   5. Two reviews Thuli must refuse, built from the live answers of part 4: a reversal where our own ceiling leaves
//      no room, and a review of another wallet.
//   6. The worker's own review step, run once on a database inside this process that is thrown away afterwards: a
//      held wallet appeals, the step rebuilds its facts from what the decision kept, asks the live graph, and keeps
//      the advice. What was sent must hold no word of the appeal and no address, and the decision must not move.
//
// Not covered: the wallets and decisions are written in this file, not drawn from a claim list or a real appeal, and
// each is asked once, so this says nothing about how steady the model steps are (replay:consistency measures that on
// g1's route) or whether the advice is good. Part 6 does not touch the hosted database or the running worker.
//
// Reads SERV_API_KEY and SERV_BASE_URL from .env and prints neither. The seven calls that reach a model cost about a
// cent in all. Exit code 0 only when every line came out as expected.
import {
  APPEAL_REVIEW_NO_ROOM_CAUSE,
  AppealReviewAnswer,
  appealTextHash,
  computeCeiling,
  computeStart,
  CURRENT_RULEBOOK,
  DEFAULT_SETTINGS,
  fromAppealReview,
  GRAPH_APPEAL_REVIEW,
  GRAPH_SCREEN,
  parseAddress,
  SCREEN_MISMATCH_CAUSE,
  SCREEN_OTHER_RECORD_CAUSE,
  ScreenAnswer,
  toAppealReviewInput,
  toGraphRecord,
  toScreenInput,
  type AppealReviewInput,
  type Facts,
  type FinalDecision,
  type ReplayRow,
  type ScreenedWallet,
} from '@thuli/core';
import { addAppeal, addAsk, createCampaign, decideAsk, getAsk, migrate, openMemoryDb, ownerAppeals, takeAsk } from '@thuli/store';
import { askFactsOf } from '../src/campaign/facts.ts';
import { reviewNext } from '../src/campaign/review.ts';
import { emptyChainMemory } from '../src/campaign/vault.ts';
import { EnvError, loadEnv } from '../src/env.ts';
import { decideWallet, OutOfCredit, type DecideDeps, type DecisionRecord } from '../src/replay/decide.ts';
import { decideViaGraph, reviewViaGraph, ServError, type ReviewReply } from '../src/serv/client.ts';

type Checks = Record<string, unknown>;
type Script<T> = { default: (input: unknown) => T };

const SCRIPTS = new URL('../../rulebook/graphs/screen/', import.meta.url);
const APPEAL_SCRIPTS = new URL('../../rulebook/graphs/appeal/', import.meta.url);
const FUNDER = parseAddress(`0x${'11'.repeat(20)}`);
const HASHES = [`0x${'a1'.repeat(32)}`, `0x${'b2'.repeat(32)}`, `0x${'c3'.repeat(32)}`] as const;
const CODE_FIELDS = ['start_outcome', 'start_rule', 'ceiling', 'path', 'record_check'] as const;

/** One ordinary wallet: old, active, funded by an exchange, with nothing linking it to anyone. */
function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    walletAgeDays: 400,
    txCountAtSnapshot: 120,
    accountType: 'eoa',
    firstFunder: { address: FUNDER, kind: 'exchange', fanoutInList: 3, hopsTraced: 0 },
    group: null,
    sharedDepositAddress: null,
    fundingBurst: null,
    claimPaidToOtherAddress: false,
    evidenceTxs: [HASHES[0]],
    missing: [],
    ...overrides,
  };
}

const WALLETS: readonly { name: string; facts: Facts }[] = [
  { name: 'old, active, exchange funded', facts: facts() },
  { name: 'age could not be read', facts: facts({ walletAgeDays: null, missing: ['walletAgeDays'] }) },
  { name: 'a contract, not a person', facts: facts({ accountType: 'contract' }) },
  {
    name: 'proven group of 9, swept',
    facts: facts({
      group: { size: 9, sameFunderWithinWindow: 9, sweptToSharedCollector: true, authoredEvidence: true, linkedByWallet: true },
      evidenceTxs: [HASHES[0], HASHES[1]],
    }),
  },
  { name: 'claim paid to another address', facts: facts({ claimPaidToOtherAddress: true }) },
  { name: '12 days old, 3 transactions', facts: facts({ walletAgeDays: 12, txCountAtSnapshot: 3 }) },
  { name: 'funded in a burst of 40', facts: facts({ fundingBurst: { wallets: 40 } }) },
  {
    name: 'unproven group of 8, swept',
    facts: facts({
      group: { size: 8, sameFunderWithinWindow: null, sweptToSharedCollector: true, authoredEvidence: false, linkedByWallet: false },
      evidenceTxs: [HASHES[0], HASHES[1]],
    }),
  },
  { name: 'deposit address shared by 2', facts: facts({ sharedDepositAddress: { sharedWithClaimants: 2 }, evidenceTxs: [HASHES[0], HASHES[2]] }) },
  { name: 'deposit address shared by 1', facts: facts({ sharedDepositAddress: { sharedWithClaimants: 1 }, evidenceTxs: [HASHES[0], HASHES[2]] }) },
];

const pad = (text: string, width: number) => (text.length >= width ? text : text + ' '.repeat(width - text.length));
const count = (n: number) => n.toLocaleString('en-US');

function tokens(record: DecisionRecord): string {
  return record.usage === null ? 'no usage sent' : `${count(record.usage.inputTokens)} tokens in, ${count(record.usage.outputTokens)} out`;
}

/** The names of the fields where the two answers differ, or an empty list when they are the same answer. */
function differing(live: Record<string, unknown>, ours: Record<string, unknown>, fields: readonly string[]): string[] {
  return fields.filter((field) => JSON.stringify(live[field]) !== JSON.stringify(ours[field]));
}

type Appealed = Pick<FinalDecision, 'action' | 'rule' | 'reason'>;
type Connection = { baseUrl: string; apiKey: string };

const YOUNG = facts({ walletAgeDays: 12, txCountAtSnapshot: 3 });
const GROUPED = facts({
  group: { size: 8, sameFunderWithinWindow: null, sweptToSharedCollector: true, authoredEvidence: false, linkedByWallet: false },
  evidenceTxs: [HASHES[0], HASHES[1]],
});

/** The appealed decisions of part 4. `model` says whether any model step should run for it. */
function appealedDecisions(codeReason: (wallet: Facts) => string): readonly { name: string; wallet: Facts; decision: Appealed; model: boolean }[] {
  return [
    { name: 'code settled it, code wrote the reason', wallet: YOUNG, decision: { action: 'partial', rule: 'A8', reason: codeReason(YOUNG) }, model: false },
    {
      name: 'a hold from a screening that failed',
      wallet: facts(),
      decision: { action: 'hold', rule: 'A1', reason: 'The screening could not be completed, so a person reviews this wallet.' },
      model: false,
    },
    { name: 'a decision the rules cannot give', wallet: facts(), decision: { action: 'exclude', rule: 'A3', reason: 'Excluded.' }, model: false },
    {
      name: 'code settled it, a model wrote the reason',
      wallet: YOUNG,
      decision: { action: 'partial', rule: 'A8', reason: 'The wallet is 12 days old with 3 transactions, under the campaign minimums, so the reward is partial.' },
      model: true,
    },
    {
      name: 'code settled it, the reason says too much',
      wallet: YOUNG,
      decision: { action: 'partial', rule: 'A8', reason: 'The wallet swept its funds to a collector shared with 40 other claim wallets, so the reward is partial.' },
      model: true,
    },
    {
      name: 'a model judged it: group of 8 held',
      wallet: GROUPED,
      decision: { action: 'hold', rule: 'A4', reason: 'This wallet is in a linked group of 8 claim wallets that swept to one shared collector.' },
      model: true,
    },
  ];
}

const APPEAL_CODE_FIELDS = ['kind', 'start_outcome', 'start_rule', 'code_allows'] as const;

/** Parts 4 and 5: the appeal review graph. Returns how many lines it printed and how many were not as expected. */
async function proveAppealReview(conn: Connection): Promise<{ total: number; failed: number }> {
  const graph = { ...conn, graphId: GRAPH_APPEAL_REVIEW.graphId };
  const recheck = ((await import(new URL('recheck.mjs', APPEAL_SCRIPTS).href)) as Script<{ result: Checks }>).default;
  const finalAdvice = ((await import(new URL('final-advice.mjs', APPEAL_SCRIPTS).href)) as Script<Record<string, unknown>>).default;
  const fixedChecks = ((await import(new URL('fixed-checks.mjs', SCRIPTS).href)) as Script<{ result: { draft: { reason: string } } }>).default;
  const codeReason = (wallet: Facts) => fixedChecks(toScreenInput(wallet, DEFAULT_SETTINGS)).result.draft.reason;
  const samples = appealedDecisions(codeReason);
  let failed = 0;
  const kept = new Map<string, { raw: string; wallet: Facts; decision: Appealed }>();

  console.log(`\ngraph: ${GRAPH_APPEAL_REVIEW.name} (${GRAPH_APPEAL_REVIEW.graphId})`);
  console.log('\n4. Decisions under appeal. Advice made by code alone must equal this repo\'s scripts; the rest must pass our checks.');
  for (const sample of samples) {
    const name = pad(sample.name, 42);
    const input = toAppealReviewInput(sample.wallet, DEFAULT_SETTINGS, sample.decision);
    const ours = {
      start: computeStart(sample.wallet, DEFAULT_SETTINGS),
      ceiling: computeCeiling(sample.wallet, DEFAULT_SETTINGS).ceiling,
      evidenceTxs: sample.wallet.evidenceTxs,
      appealed: sample.decision.action,
    };
    let reply: ReviewReply;
    try {
      reply = await reviewViaGraph(input, graph);
    } catch (error) {
      if (!(error instanceof ServError)) throw error;
      if (error.status === 402) throw new OutOfCredit();
      failed += 1;
      console.log(`  ${name} NO ANSWER: the call to SERV failed${error.status === null ? '' : ` with status ${error.status}`}`);
      continue;
    }
    let live: Record<string, unknown> = {};
    try {
      const parsed = AppealReviewAnswer.safeParse(JSON.parse(reply.rawText));
      if (parsed.success) live = parsed.data;
    } catch {
      // Left empty: every field then differs, and the line below says so.
    }
    const read = fromAppealReview(reply.rawText, ours);
    const used = reply.usage === null ? 'no usage sent' : `${count(reply.usage.inputTokens)} tokens in, ${count(reply.usage.outputTokens)} out`;
    const run = `run ${reply.requestId ?? 'none'}`;
    const said = read.ok ? pad(`${read.review.advice}, ${read.review.kind}`, 24) : pad('refused', 24);
    if (!sample.model) {
      const expected = finalAdvice({ recheck: recheck(input).result, evidence_tx_hashes: sample.wallet.evidenceTxs });
      const fields = differing(live, expected, Object.keys(AppealReviewAnswer.shape));
      const same = read.ok && fields.length === 0;
      if (!same) failed += 1;
      else kept.set(sample.name, { raw: reply.rawText, wallet: sample.wallet, decision: sample.decision });
      const verdict = same ? "same as the repo's code" : `DIFFERS in ${fields.join(', ') || 'our own reading'}${read.ok ? '' : ` (${read.cause})`}`;
      console.log(`  ${name} ${said} ${pad(verdict, 26)} ${used}, ${run}`);
    } else {
      const expected = recheck(input).result;
      const ourCode: Record<string, unknown> = { kind: expected.kind, start_outcome: expected.start_outcome, start_rule: expected.start_rule, code_allows: expected.ceiling };
      const fields = differing(live, ourCode, APPEAL_CODE_FIELDS);
      const good = read.ok && fields.length === 0;
      if (!good) failed += 1;
      const codePart = fields.length === 0 ? 'code part same' : `CODE PART DIFFERS in ${fields.join(', ')}`;
      console.log(`  ${name} ${said} ${codePart}, ${read.ok ? 'passed our checks' : `REFUSED: ${read.cause}`}, ${used}, ${run}`);
      if (read.ok) {
        const second = read.review.secondAction === null ? '' : ` Second look: ${read.review.secondAction}.`;
        const backed = read.review.reasonBacked === null ? '' : ` Reason backed by the record: ${read.review.reasonBacked ? 'yes' : 'no'}.`;
        console.log(`  ${' '.repeat(42)} reason: ${read.review.reason}${second}${backed}`);
        if (read.review.gap !== null) console.log(`  ${' '.repeat(42)} gap: ${read.review.gap}`);
      }
    }
  }

  console.log('\n5. Reviews Thuli must refuse, built from the live answers above.');
  const settled = kept.get('code settled it, code wrote the reason');
  const doubted = kept.get('a hold from a screening that failed');
  if (settled === undefined || doubted === undefined) {
    console.log('  NOT RUN: the two live answers this part is built from did not come back as expected');
    return { total: samples.length + 2, failed: failed + 2 };
  }
  const oursFor = (wallet: Facts, appealed: Appealed['action']) => ({
    start: computeStart(wallet, DEFAULT_SETTINGS),
    ceiling: computeCeiling(wallet, DEFAULT_SETTINGS).ceiling,
    evidenceTxs: wallet.evidenceTxs,
    appealed,
  });
  const attacks: [string, string, ReturnType<typeof oursFor>, string][] = [
    [
      'a reversal for a wallet already at its ceiling',
      JSON.stringify({ ...(JSON.parse(settled.raw) as object), advice: 'reverse' }),
      oursFor(settled.wallet, settled.decision.action),
      APPEAL_REVIEW_NO_ROOM_CAUSE,
    ],
    ["another wallet's review, sent as this wallet's", doubted.raw, oursFor(settled.wallet, settled.decision.action), SCREEN_MISMATCH_CAUSE],
  ];
  for (const [name, raw, ours, expected] of attacks) {
    const read = fromAppealReview(raw, ours);
    const refused = !read.ok && read.cause === expected;
    if (!refused) failed += 1;
    console.log(`  ${pad(name, 52)} ${refused ? `refused: ${expected}` : 'NOT REFUSED AS EXPECTED'}`);
  }
  return { total: samples.length + 2, failed };
}

/** Part 6: the worker's review step on a throwaway database in this process, against the live graph. */
async function proveReviewStep(conn: Connection): Promise<{ total: number; failed: number }> {
  const graph = { ...conn, graphId: GRAPH_APPEAL_REVIEW.graphId };
  const campaignId = 'proof-campaign';
  const wallet = parseAddress(`0x${'c7'.repeat(20)}`);
  const signature = `0x${'ab'.repeat(65)}`;
  const appealText = 'This wallet is mine alone. Please look again.';
  const storedReason = 'This wallet is in a linked group of 8 claim wallets that swept to one shared collector.';
  const began = new Date();
  const at = (seconds: number) => new Date(began.getTime() + seconds * 1000);
  const start = computeStart(GROUPED, DEFAULT_SETTINGS);
  let failed = 0;
  console.log("\n6. The worker's review step, on a database inside this process that is thrown away afterwards.");
  const db = await openMemoryDb();
  try {
    await migrate(db);
    await createCampaign(db, {
      id: campaignId,
      name: 'Proof',
      chain: 84532,
      vault: parseAddress(`0x${'a1'.repeat(20)}`),
      token: parseAddress(`0x${'70'.repeat(20)}`),
      owner: parseAddress(`0x${'0e'.repeat(20)}`),
      agent: parseAddress(`0x${'ad'.repeat(20)}`),
      rewardPerWallet: '1000000',
      perWalletCap: '1000000',
      partialShareBps: DEFAULT_SETTINGS.partialShareBps,
      maxSlots: 3,
      rulebook: CURRENT_RULEBOOK,
      settings: {},
      status: 'open',
      opensAt: at(-3600),
      closesAt: at(86_400),
      createdAt: at(-3600),
      vaultBlock: null,
    });
    const signedAt = Math.floor(began.getTime() / 1000);
    await addAsk(db, { campaignId, wallet, signedAt, signature }, began);
    await takeAsk(db, began, 300, 10);
    await decideAsk(
      db,
      {
        campaignId,
        wallet,
        action: start.outcome,
        shareBps: 0,
        rule: start.rule,
        reason: storedReason,
        citedTxs: [],
        notChecked: [],
        facts: askFactsOf(GROUPED),
        servRequestId: 'proof-run',
        record: toGraphRecord(GROUPED, start) as Record<string, unknown>,
      },
      at(1),
    );
    await addAppeal(db, { campaignId, wallet, text: appealText, textHash: appealTextHash(appealText), signedAt, signature }, at(2));

    const sent: AppealReviewInput[] = [];
    const logged: string[] = [];
    let clock = at(3);
    const deps = {
      db,
      now: () => clock,
      log: (line: string) => logged.push(line),
      memory: emptyChainMemory(),
      review: (input: AppealReviewInput) => {
        sent.push(input);
        return reviewViaGraph(input, graph);
      },
    };
    const outcome = await reviewNext(deps);
    const row = (await ownerAppeals(db, campaignId))[0];
    const review = row?.review ?? null;
    const reviewed = outcome.kind === 'reviewed' && review !== null;
    if (!reviewed) failed += 1;
    const cause = 'cause' in outcome ? `: ${outcome.cause}` : '';
    console.log(
      reviewed
        ? `  a held wallet's appeal was reviewed and the advice kept: ${review.advice}, decision ${review.kind}, run ${row?.reviewRequestId ?? 'none'}`
        : `  NOT REVIEWED: the step answered ${outcome.kind}${cause}`,
    );
    if (review !== null) console.log(`  ${' '.repeat(2)}reason: ${review.reason}`);

    const wire = JSON.stringify(sent).toLowerCase();
    const onlyThree = sent.length === 1 && Object.keys(sent[0] ?? {}).sort().join(' ') === 'decision record settings';
    const leaked = [appealText, appealTextHash(appealText), signature, wallet, wallet.slice(2)].some((kept) => wire.includes(kept.toLowerCase()));
    if (!onlyThree || leaked) failed += 1;
    console.log(
      onlyThree && !leaked
        ? "  what was sent: the record, the campaign's numbers and the decision; no word of the appeal, no signature, no address"
        : '  WHAT WAS SENT HELD MORE THAN IT SHOULD',
    );

    clock = at(86_400);
    const again = await reviewNext(deps);
    const ask = await getAsk(db, campaignId, wallet);
    const unmoved = ask?.action === start.outcome && ask.rule === start.rule && ask.appeal?.outcome === 'open' && again.kind === 'idle' && sent.length === 1;
    if (!unmoved) failed += 1;
    console.log(
      unmoved
        ? `  the decision did not move (still ${start.outcome} under ${start.rule}, appeal still open), and a later run made no second call`
        : '  THE DECISION MOVED OR A SECOND CALL WAS MADE',
    );
  } finally {
    await db.close();
  }
  return { total: 3, failed };
}

async function main(): Promise<number> {
  const env = loadEnv();
  const connection = { baseUrl: env.SERV_BASE_URL, apiKey: env.SERV_API_KEY, graphId: GRAPH_SCREEN.graphId };
  // Loaded by path at run time: the scripts are the plain JavaScript pasted into SERV's console, with no types.
  const fixedChecks = ((await import(new URL('fixed-checks.mjs', SCRIPTS).href)) as Script<{ result: Checks }>).default;
  const finalChecks = ((await import(new URL('final-checks.mjs', SCRIPTS).href)) as Script<Record<string, unknown>>).default;
  const deps: DecideDeps = {
    viaGraph: (record, wallet) => decideViaGraph(record, wallet, connection),
    // The proof is about the graph alone, so the plain model route gives no answer and a refused graph answer holds.
    viaV2: async () => {
      throw new ServError('the proof does not ask the plain model route', null, null);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  console.log(`graph: ${GRAPH_SCREEN.name} (${GRAPH_SCREEN.graphId})`);
  let failed = 0;
  const liveAnswers = new Map<string, { raw: string; wallet: ScreenedWallet }>();
  const lines: Record<'settled' | 'reviewed', string[]> = { settled: [], reviewed: [] };

  for (const [index, sample] of WALLETS.entries()) {
    const wallet: ScreenedWallet = { facts: sample.facts, settings: DEFAULT_SETTINGS };
    const start = computeStart(sample.facts, DEFAULT_SETTINGS);
    const row: ReplayRow = {
      wallet: `0x${(index + 1).toString(16).padStart(40, '0')}`,
      start,
      ceiling: computeCeiling(sample.facts, DEFAULT_SETTINGS).ceiling,
      facts: sample.facts,
    };
    const { result: checks } = fixedChecks(toScreenInput(sample.facts, DEFAULT_SETTINGS));
    const record = await decideWallet(row, DEFAULT_SETTINGS, deps, 'auto');
    const name = pad(sample.name, 31);
    if (record === null) {
      failed += 1;
      lines[checks.path === 'settled' ? 'settled' : 'reviewed'].push(`  ${name} NO ANSWER: the call to SERV failed`);
      continue;
    }
    const parsed = ScreenAnswer.safeParse(JSON.parse(record.rawText));
    const live: Record<string, unknown> = parsed.success ? parsed.data : {};
    const outcome = pad(`${record.action} ${record.rule}`, 11);
    const run = `run ${record.requestId ?? 'none'}`;

    if (checks.path === 'settled') {
      const ours = finalChecks({ checks, evidence_tx_hashes: sample.facts.evidenceTxs });
      const fields = differing(live, ours, Object.keys(ScreenAnswer.shape));
      const same = parsed.success && fields.length === 0 && record.accepted && record.mode === 'v3';
      if (!same) failed += 1;
      else liveAnswers.set(sample.name, { raw: record.rawText, wallet });
      const verdict = same ? "same as the repo's code" : `DIFFERS in ${fields.join(', ') || 'shape'}${record.cause === null ? '' : ` (${record.cause})`}`;
      lines.settled.push(`  ${name} ${outcome} ${pad(verdict, 26)} ${tokens(record)}, ${run}`);
    } else {
      const fields = differing(live, checks, CODE_FIELDS);
      const good = parsed.success && fields.length === 0 && record.accepted && record.mode === 'v3';
      if (!good) failed += 1;
      const codePart = fields.length === 0 ? `code part same (start ${start.outcome} ${start.rule})` : `CODE PART DIFFERS in ${fields.join(', ')}`;
      const checked = record.accepted ? 'passed our checks' : `REFUSED: ${record.cause ?? 'no cause'}`;
      lines.reviewed.push(`  ${name} ${outcome} ${codePart}, ${checked}, ${tokens(record)}, ${run}`);
      lines.reviewed.push(`  ${' '.repeat(31)} reason: ${record.reason}`);
    }
  }

  console.log("\n1. Wallets the graph's code settles alone. The live answer must equal this repo's scripts, field for field.");
  for (const line of lines.settled) console.log(line);
  console.log('\n2. Wallets a model step reviews. The code-made part must equal ours, and the answer must pass our checks.');
  for (const line of lines.reviewed) console.log(line);

  console.log('\n3. Answers Thuli must refuse, built from the live answers above.');
  const young = liveAnswers.get('12 days old, 3 transactions');
  const plain = liveAnswers.get('old, active, exchange funded');
  if (young === undefined || plain === undefined) {
    failed += 1;
    console.log('  NOT RUN: the two live answers this part is built from did not come back as expected');
  } else {
    const attacks: [string, string, ScreenedWallet, string][] = [
      [
        'a partial-only wallet, rewritten to pay in full',
        JSON.stringify({ ...(JSON.parse(young.raw) as object), start_outcome: 'full', start_rule: 'A9', ceiling: 'full', action: 'full', rule: 'A9' }),
        young.wallet,
        SCREEN_MISMATCH_CAUSE,
      ],
      ["another wallet's full reward, sent as this wallet's", plain.raw, young.wallet, SCREEN_OTHER_RECORD_CAUSE],
    ];
    for (const [name, raw, wallet, expected] of attacks) {
      const record = toGraphRecord(wallet.facts, computeStart(wallet.facts, wallet.settings));
      const read = GRAPH_SCREEN.toAnswer(raw, record, wallet);
      const refused = !read.ok && read.cause === expected;
      if (!refused) failed += 1;
      console.log(`  ${pad(name, 52)} ${refused ? `refused: ${expected}` : 'NOT REFUSED AS EXPECTED'}`);
    }
  }

  const serv = { baseUrl: env.SERV_BASE_URL, apiKey: env.SERV_API_KEY };
  const appeal = await proveAppealReview(serv);
  const step = await proveReviewStep(serv);
  failed += appeal.failed + step.failed;
  const total = WALLETS.length + 2 + appeal.total + step.total;
  console.log(`\nresult: ${total - failed} of ${total} lines as expected`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof EnvError) {
      console.error(error.message);
      process.exitCode = 2;
      return;
    }
    process.exitCode = 1;
    if (error instanceof OutOfCredit) {
      console.error('SERV answered 402: the balance does not cover a graph call. Nothing was decided.');
      return;
    }
    // Library errors can quote the request, so only the error's class name is printed (threat model C40).
    console.error(`prove-graph stopped: ${error instanceof Error ? error.name : 'unknown error'}`);
  },
);
