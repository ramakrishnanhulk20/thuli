// Not covered here: what a model would answer on either run (these are stored decisions), the rulebook re-check each
// record goes through first (versions.test.ts), the SERV credit figures (read from the console balance by a person and
// passed in), and the runs-score script's file reading (npm run runs:score is the check for that). The last block reads
// the real stored runs under data/, which git ignores, so a clean clone skips it.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeCeiling,
  computeStart,
  CURRENT_RULEBOOK,
  DEFAULT_SETTINGS,
  parseAddress,
  type Facts,
  type FarmKeyEntry,
  type ReplayRow,
} from '@thuli/core';
import { answerPath, type DecisionRecord } from '../src/replay/decide.ts';
import { wilson } from '../src/replay/hopScore.ts';
import { compareRuns, runsToMarkdown, scoreRun, type RunMeta, type RunRecords } from '../src/replay/runScore.ts';
import { asRulebook } from '../src/replay/versions.ts';

const LONG_DASH = String.fromCharCode(0x2014);
const wallet = (tag: string) => `0x${tag.repeat(20)}`;
const [W1, W2, W3, W4, H1, H2, H3, H4] = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4'].map(wallet) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

const PLAIN: Facts = {
  walletAgeDays: 324,
  txCountAtSnapshot: 16,
  accountType: 'eoa',
  firstFunder: { address: parseAddress(wallet('f1')), kind: 'contract', fanoutInList: 63, hopsTraced: 0 },
  group: null,
  sharedDepositAddress: null,
  fundingBurst: null,
  claimPaidToOtherAddress: false,
  evidenceTxs: [],
  missing: [],
};
const IN_GROUP: Facts = {
  ...PLAIN,
  group: { size: 23, sameFunderWithinWindow: 23, sweptToSharedCollector: false, authoredEvidence: false, linkedByWallet: false },
};

function rowFor(address: string, facts: Facts): ReplayRow {
  return { wallet: address, start: computeStart(facts, DEFAULT_SETTINGS), ceiling: computeCeiling(facts, DEFAULT_SETTINGS).ceiling, facts };
}

// A record that keeps its row's start, as the graph's code step leaves it: no model tokens unless a test says so.
function recordFor(row: ReplayRow, overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    wallet: row.wallet,
    mode: 'v3',
    fallback: false,
    start: row.start,
    ceiling: row.ceiling,
    requestId: 'run-1',
    rawText: '',
    usage: { inputTokens: 0, outputTokens: 0 },
    verdict: 'unclear',
    modelAction: null,
    modelRule: null,
    action: row.start.outcome,
    shareBps: row.start.outcome === 'full' ? 10_000 : 0,
    rule: row.start.rule,
    reason: 'The code step settled this wallet.',
    citedTxs: [],
    clampedFrom: null,
    accepted: true,
    cause: null,
    secondAsk: false,
    firstCause: null,
    ...overrides,
  };
}

const ROWS = [rowFor(W1, IN_GROUP), rowFor(W2, IN_GROUP), rowFor(W3, PLAIN), rowFor(W4, PLAIN)];
const [R1, R2, R3, R4] = ROWS as [ReplayRow, ReplayRow, ReplayRow, ReplayRow];
const HOP_ROWS = [H1, H2, H3, H4].map((address) => rowFor(address, PLAIN));
const KEY = new Map<string, FarmKeyEntry>([
  [W1, { collector: wallet('c1'), family: 1, fundingWallet: null }],
  // In another letter case than the row, as an answer key file may hold it.
  [W2.toUpperCase().replace('0X', '0x'), { collector: wallet('c1'), family: 1, fundingWallet: null }],
]);
const META: RunMeta = { date: '2026-12-07', hopDate: '2026-12-07', spentCents: 800 };
const READ = { usage: { inputTokens: 900, outputTokens: 60 } } as const;
const HELD_ON_DOUBT = { action: 'hold', shareBps: 0, rule: 'A1', accepted: false, cause: 'the model reply was not valid JSON', secondAsk: true } as const;

const onPath = (path: unknown) => ({ rawText: JSON.stringify({ path }) });

const hop = (held: number, rows = HOP_ROWS) => rows.map((row, index) => recordFor(row, index < held ? { action: 'hold', shareBps: 0, rule: 'A4' } : {}));

function run(overrides: Partial<RunRecords> = {}): RunRecords {
  return {
    robo: [recordFor(R1, READ), recordFor(R2), recordFor(R3), recordFor(R4, { ...READ, ...HELD_ON_DOUBT })],
    hopControl: hop(1),
    hopRemoved: hop(0),
    ...overrides,
  };
}

describe('scoreRun', () => {
  it('counts who a model read, what the checks refused, and who was held, on the farm key and off it', () => {
    expect(R1.start.outcome).toBe('hold');
    expect(R3.start.outcome).toBe('full');
    const score = scoreRun(run(), META, ROWS, KEY);
    expect(score).toEqual({
      ...META,
      wallets: 4,
      settledByCode: 2,
      reviewedByModel: 2,
      paths: null,
      tokens: { input: 1800, output: 120 },
      secondAsks: 1,
      notAccepted: 1,
      farm: { held: 2, wallets: 2, families: { total: 1, touched: 1, fullyHeld: 1 } },
      other: { wallets: 2, hold: 1, exclude: 0 },
      hopControl: { held: 1, wallets: 4, rate: 0.25, ...(wilson(1, 4) as { low: number; high: number }) },
      hopRemoved: { held: 0, wallets: 4, rate: 0 },
    });
    expect(score.settledByCode + score.reviewedByModel).toBe(score.wallets);
  });

  it('counts a record with no usage at all as settled by code, never as read by a model', () => {
    const score = scoreRun(run({ robo: [recordFor(R1, { usage: null }), recordFor(R2), recordFor(R3), recordFor(R4)] }), META, ROWS, KEY);
    expect(score.reviewedByModel).toBe(0);
    expect(score.settledByCode).toBe(4);
  });

  it('counts the wallets on each path the answers name', () => {
    const robo = [
      recordFor(R1, { ...READ, ...onPath('review_hold') }),
      recordFor(R2, { ...READ, ...onPath('review_hold') }),
      recordFor(R3, { ...READ, ...onPath('review_reward') }),
      recordFor(R4, onPath('settled')),
    ];
    const score = scoreRun(run({ robo }), META, ROWS, KEY);
    expect(score.paths).toEqual({ settled: 1, reviewHold: 2, reviewReward: 1 });
    expect(score.paths?.settled).toBe(score.settledByCode);
  });

  it('refuses a run where only some answers name a path, so the split cannot leave wallets out', () => {
    const robo = [recordFor(R1, onPath('settled')), recordFor(R2), recordFor(R3), recordFor(R4)];
    expect(() => scoreRun(run({ robo }), META, ROWS, KEY)).toThrow('some answers in this run name a path and some do not');
  });

  it('refuses a run with an answer whose path its token use contradicts', () => {
    const robo = [recordFor(R1, { ...READ, ...onPath('settled') }), recordFor(R2), recordFor(R3), recordFor(R4)];
    expect(() => scoreRun(run({ robo }), META, ROWS, KEY)).toThrow('which its token use contradicts');
  });

  it('counts an exclude as held on the Hop samples and apart from holds on the other wallets', () => {
    const excluded = { action: 'exclude', shareBps: 0, rule: 'A3' } as const;
    const score = scoreRun(
      run({ robo: [recordFor(R1), recordFor(R2), recordFor(R3, excluded), recordFor(R4)], hopRemoved: [recordFor(HOP_ROWS[0] as ReplayRow, excluded)] }),
      META,
      ROWS,
      KEY,
    );
    expect(score.other).toEqual({ wallets: 2, hold: 0, exclude: 1 });
    expect(score.hopRemoved).toEqual({ held: 1, wallets: 1, rate: 1 });
  });

  it('refuses a run with a ROBO wallet left undecided, so a missing answer cannot read as a wallet not held', () => {
    expect(() => scoreRun(run({ robo: [recordFor(R1), recordFor(R2), recordFor(R3)] }), META, ROWS, KEY)).toThrow('a ROBO wallet has no decision in this run');
  });

  it.each([
    ['control', { hopControl: [] }, 'the Hop control sample is empty'],
    ['removed', { hopRemoved: [] }, 'the Hop removed sample is empty'],
  ])('refuses an empty Hop %s sample instead of publishing a rate of nothing', (_name, change, message) => {
    expect(() => scoreRun(run(change), META, ROWS, KEY)).toThrow(message);
  });
});

describe('compareRuns', () => {
  const BEFORE_META: RunMeta = { date: '2026-11-10', hopDate: '2026-11-11', spentCents: 1751 };
  const before = () => ({
    records: run({ robo: [recordFor(R1, READ), recordFor(R2, READ), recordFor(R3, { ...READ, ...HELD_ON_DOUBT }), recordFor(R4, { ...READ, ...HELD_ON_DOUBT })], hopControl: hop(2) }),
    meta: BEFORE_META,
  });
  const after = (overrides: Partial<RunRecords> = {}) => ({ records: run(overrides), meta: META });

  it('scores both runs on the same rows and counts the wallets whose outcome differs', () => {
    const comparison = compareRuns(before(), after(), ROWS, KEY);
    expect(comparison.before.date).toBe('2026-11-10');
    expect(comparison.before.other.hold).toBe(2);
    expect(comparison.after.other.hold).toBe(1);
    expect(comparison.before.settledByCode).toBe(0);
    expect(comparison.before.hopControl.held).toBe(2);
    expect(comparison.after.hopControl.held).toBe(1);
    // W3 went from a doubt hold to its start; W4 is held in both.
    expect(comparison.changed).toEqual({ wallets: 1, onFarmKey: 0 });
  });

  it('counts a changed farm key wallet as one on the key, whatever letter case the key holds it in', () => {
    const released = after({ robo: [recordFor(R1, READ), recordFor(R2, { action: 'partial', shareBps: 5000 }), recordFor(R3), recordFor(R4, { ...READ, ...HELD_ON_DOUBT })] });
    expect(compareRuns(before(), released, ROWS, KEY).changed).toEqual({ wallets: 2, onFarmKey: 1 });
  });

  it.each([
    ['another wallet in the control sample', { hopControl: hop(1, [...HOP_ROWS.slice(0, 3), rowFor(wallet('b9'), PLAIN)]) }],
    ['a shorter control sample', { hopControl: hop(1, HOP_ROWS.slice(0, 3)) }],
    ['a wallet twice in the removed sample', { hopRemoved: hop(0, [...HOP_ROWS.slice(0, 3), HOP_ROWS[0] as ReplayRow]) }],
  ])('refuses %s, because a rate from another draw is no comparison', (_name, change) => {
    expect(() => compareRuns(before(), after(change), ROWS, KEY)).toThrow('the two runs hold different Hop samples');
    expect(() => compareRuns(after(change), before(), ROWS, KEY)).toThrow('the two runs hold different Hop samples');
  });
});

describe('answerPath', () => {
  it.each(['review_hold', 'review_reward'] as const)('reads %s from an answer that used a model', (path) => {
    expect(answerPath(recordFor(R3, { ...READ, ...onPath(path) }))).toBe(path);
  });

  it('reads settled from an answer that used no model tokens, or that carries no usage at all', () => {
    expect(answerPath(recordFor(R3, onPath('settled')))).toBe('settled');
    expect(answerPath(recordFor(R3, { ...onPath('settled'), usage: null }))).toBe('settled');
  });

  it.each([
    ['a reply that is not JSON', recordFor(R3, { rawText: 'not json' })],
    ['an empty reply', recordFor(R3)],
    ['a reply that is JSON null', recordFor(R3, { rawText: 'null' })],
    ['an answer from before the sharded graph', recordFor(R3, { rawText: JSON.stringify({ verdict: 'unclear' }) })],
    ['a path outside the list', recordFor(R3, { ...READ, ...onPath('weigh_contested') })],
    ['a path that is not text', recordFor(R3, onPath(7))],
  ])('gives null for %s', (_label, record) => {
    expect(answerPath(record)).toBeNull();
  });

  it('refuses a settled path on a record that used model tokens, and a review path on one that used none', () => {
    expect(() => answerPath(recordFor(R3, { ...READ, ...onPath('settled') }))).toThrow('names the path settled, which its token use contradicts');
    expect(() => answerPath(recordFor(R3, onPath('review_hold')))).toThrow('names the path review_hold, which its token use contradicts');
    expect(() => answerPath(recordFor(R3, { ...onPath('review_reward'), usage: null }))).toThrow('which its token use contradicts');
  });
});

describe('runsToMarkdown', () => {
  it('prints each run in its own column with the numbers of the comparison and no long dash', () => {
    const comparison = compareRuns(
      { records: run({ hopControl: hop(2) }), meta: { date: '2026-11-10', hopDate: '2026-11-11', spentCents: 1751 } },
      { records: run(), meta: META },
      ROWS,
      KEY,
    );
    const text = runsToMarkdown(comparison);
    expect(text).toContain('| Measure | Run of 2026-11-10 | Run of 2026-12-07 |');
    expect(text).toContain('| Settled by code, no model called | 2 (50.00%) | 2 (50.00%) |');
    expect(text).toContain('| Paths the answers name: settled, hold review, reward review | none named | none named |');
    expect(text).toContain('| SERV credit spent on ROBO | $17.51, 437.750 cents a wallet | $8.00, 200.000 cents a wallet |');
    expect(text).toContain('2 of 4 (50.00%');
    expect(text).toContain('1 of 4 (25.00%');
    expect(text).toContain('ROBO wallets whose outcome differs between the runs: 0, of which 0 are on the farm key.');
    expect(text).not.toContain(LONG_DASH);
  });
});

const dataFile = (name: string) => fileURLToPath(new URL(`../../../data/${name}`, import.meta.url));
const keyFile = fileURLToPath(new URL('../../../reference/answer-keys/robo-farm-claim-wallets-reconstructed.csv', import.meta.url));
const STORED = [
  'replay/robo/rows.jsonl',
  'replay/hop/rows.jsonl',
  'replay/robo/decisions.jsonl',
  'replay/hop/decisions-sample.jsonl',
  'replay/hop/decisions-eliminated.jsonl',
  'replay/robo-sharded/decisions.jsonl',
  'replay/hop-sharded/decisions-sample.jsonl',
  'replay/hop-sharded/decisions-eliminated.jsonl',
] as const;
const hasBothRuns = STORED.every((name) => fs.existsSync(dataFile(name))) && fs.existsSync(keyFile);

function storedLines<T>(name: string): T[] {
  return fs.readFileSync(dataFile(name), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as T);
}

describe.runIf(hasBothRuns)('the two real stored runs', () => {
  it('give the published comparison: the same farm catch, fewer other wallets held, and no answer refused on the sharded graph', async () => {
    const { loadFarmKey } = await import('../src/replay/answerKeys.ts');
    const roboRows = storedLines<ReplayRow>('replay/robo/rows.jsonl');
    const rows = {
      robo: new Map(roboRows.map((row) => [row.wallet, row])),
      hop: new Map(storedLines<ReplayRow>('replay/hop/rows.jsonl').map((row) => [row.wallet, row])),
    };
    const underToday = (name: string, byWallet: Map<string, ReplayRow>) =>
      storedLines<{ value: DecisionRecord }>(name).map(({ value }) => asRulebook(value, byWallet.get(value.wallet) as ReplayRow, DEFAULT_SETTINGS, CURRENT_RULEBOOK));
    const load = (robo: string, hopDir: string): RunRecords => ({
      robo: underToday(`replay/${robo}/decisions.jsonl`, rows.robo),
      hopControl: underToday(`replay/${hopDir}/decisions-sample.jsonl`, rows.hop),
      hopRemoved: underToday(`replay/${hopDir}/decisions-eliminated.jsonl`, rows.hop),
    });
    const { before, after, changed } = compareRuns(
      { records: load('robo', 'hop'), meta: { date: '2026-11-10', hopDate: '2026-11-11', spentCents: 1751 } },
      { records: load('robo-sharded', 'hop-sharded'), meta: META },
      roboRows,
      loadFarmKey(keyFile),
    );

    expect(before.farm).toEqual(after.farm);
    expect(after.farm).toMatchObject({ held: 11_173, wallets: 11_282 });
    expect(before.other).toEqual({ wallets: 24_041, hold: 283, exclude: 66 });
    expect(after.other).toEqual({ wallets: 24_041, hold: 271, exclude: 66 });
    expect(before).toMatchObject({ settledByCode: 0, secondAsks: 1679, notAccepted: 64 });
    expect(after).toMatchObject({ settledByCode: 23_817, reviewedByModel: 11_506, secondAsks: 0, notAccepted: 0 });
    expect(before.paths).toBeNull();
    expect(after.paths).toEqual({ settled: 23_817, reviewHold: 11_422, reviewReward: 84 });
    expect(before.hopControl).toMatchObject({ held: 15, wallets: 1500 });
    expect(after.hopControl).toMatchObject({ held: 5, wallets: 1500 });
    expect(before.hopRemoved).toMatchObject({ held: 15, wallets: 500 });
    expect(after.hopRemoved).toMatchObject({ held: 0, wallets: 500 });
    expect(changed).toEqual({ wallets: 12, onFarmKey: 0 });
  }, 180_000);
});
