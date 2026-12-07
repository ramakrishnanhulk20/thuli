import type { FarmKeyEntry, Outcome, ReplayRow } from '@thuli/core';
import { answerPath, type DecisionRecord } from './decide.ts';
import { scoreDecisions } from './decisionScore.ts';
import { wilson } from './hopScore.ts';

/** The stored decisions of one full run: the ROBO replay and the two Hop samples drawn for it. */
export interface RunRecords {
  robo: DecisionRecord[];
  hopControl: DecisionRecord[];
  hopRemoved: DecisionRecord[];
}

/** What a run's files cannot say about themselves. */
export interface RunMeta {
  /** The day the ROBO run finished. */
  date: string;
  /** The day the Hop samples were asked. */
  hopDate: string;
  /** SERV credit the ROBO run spent, read from the console balance. */
  spentCents: number;
}

/** One run, scored on its stored decisions. Held means hold or exclude unless a field says otherwise. */
export interface RunScore extends RunMeta {
  wallets: number;
  /** Wallets whose answer used no model tokens: the graph's code step settled them. */
  settledByCode: number;
  /** Wallets a model read. Always wallets less settledByCode. */
  reviewedByModel: number;
  /** ROBO wallets on each path the graph's own answers name. Null for a run whose answers name no path. */
  paths: { settled: number; reviewHold: number; reviewReward: number } | null;
  tokens: { input: number; output: number };
  /** First answers the checks refused, each asked a second time. */
  secondAsks: number;
  /** Final answers the checks do not accept: held on doubt, or replaced by the code's own start. */
  notAccepted: number;
  farm: { held: number; wallets: number; families: { total: number; touched: number; fullyHeld: number } };
  other: { wallets: number; hold: number; exclude: number };
  hopControl: { held: number; wallets: number; rate: number; low: number; high: number };
  hopRemoved: { held: number; wallets: number; rate: number };
}

export interface RunComparison {
  before: RunScore;
  after: RunScore;
  /** ROBO wallets whose final outcome differs between the two runs, and how many of those are on the farm key. */
  changed: { wallets: number; onFarmKey: number };
}

// Both sides of every address comparison go through this one function (C.2 standard 2).
function lower(value: string): string {
  return value.toLowerCase();
}

function isHeld(outcome: Outcome): boolean {
  return outcome === 'hold' || outcome === 'exclude';
}

function usedAModel(record: DecisionRecord): boolean {
  return record.usage !== null && record.usage.inputTokens > 0;
}

// A run names a path on every answer or on none. A mix would publish a split that leaves wallets out.
function pathsOf(records: DecisionRecord[]): RunScore['paths'] {
  const paths = { settled: 0, reviewHold: 0, reviewReward: 0 };
  let named = 0;
  for (const record of records) {
    const path = answerPath(record);
    if (path === null) continue;
    named += 1;
    if (path === 'settled') paths.settled += 1;
    else if (path === 'review_hold') paths.reviewHold += 1;
    else paths.reviewReward += 1;
  }
  if (named === 0) return null;
  if (named !== records.length) throw new RangeError('some answers in this run name a path and some do not');
  return paths;
}

function heldOf(records: DecisionRecord[], what: string): { held: number; wallets: number; rate: number } {
  if (records.length === 0) throw new RangeError(`the ${what} sample is empty`);
  const held = records.filter((record) => isHeld(record.action)).length;
  return { held, wallets: records.length, rate: held / records.length };
}

/**
 * Scores one run. Pure: no network, no clock, no files.
 *
 * Pass records already checked under the rulebook the comparison is made on (asRulebook), so both runs are measured by
 * the same checks. A run with an undecided ROBO wallet is refused: a missing answer would read as a wallet not held.
 *
 * @throws RangeError when a ROBO row has no decision, a Hop sample is empty, two rows or records name one wallet, only
 * some answers name a path, or an answer's path contradicts its token use.
 * @throws Error STALE_DECISION when a ROBO record's start or ceiling differs from its row's.
 */
export function scoreRun(records: RunRecords, meta: RunMeta, roboRows: ReplayRow[], key: Map<string, FarmKeyEntry>): RunScore {
  const score = scoreDecisions(records.robo, roboRows, key, new Map());
  if (score.undecided > 0) throw new RangeError('a ROBO wallet has no decision in this run');

  const rowWallets = new Set(roboRows.map((row) => lower(row.wallet)));
  const inRows = records.robo.filter((record) => rowWallets.has(lower(record.wallet)));
  const reviewedByModel = inRows.filter(usedAModel).length;
  const keyWallets = new Set([...key.keys()].map(lower));
  const farmWallets = roboRows.filter((row) => keyWallets.has(lower(row.wallet))).length;

  const control = heldOf(records.hopControl, 'Hop control');
  const interval = wilson(control.held, control.wallets);
  return {
    ...meta,
    wallets: score.wallets,
    settledByCode: score.wallets - reviewedByModel,
    reviewedByModel,
    paths: pathsOf(inRows),
    tokens: {
      input: score.tokens.v3.input + score.tokens.v2.input,
      output: score.tokens.v3.output + score.tokens.v2.output,
    },
    secondAsks: score.secondAsks.asked,
    notAccepted: score.decided - score.accepted,
    farm: { held: score.finalHeld.key, wallets: farmWallets, families: score.families },
    other: { wallets: score.wallets - farmWallets, hold: score.final.other.hold, exclude: score.final.other.exclude },
    hopControl: { ...control, low: interval?.low ?? 0, high: interval?.high ?? 0 },
    hopRemoved: heldOf(records.hopRemoved, 'Hop removed'),
  };
}

/**
 * Lines two runs up over the same ROBO rows and farm key, and counts the wallets whose outcome differs. Pure.
 *
 * @throws RangeError when the two Hop samples are not the same wallets in both runs, because a rate from another draw
 * is no comparison, and for everything scoreRun throws on.
 */
export function compareRuns(
  before: { records: RunRecords; meta: RunMeta },
  after: { records: RunRecords; meta: RunMeta },
  roboRows: ReplayRow[],
  key: Map<string, FarmKeyEntry>,
): RunComparison {
  const sameWallets = (one: DecisionRecord[], other: DecisionRecord[]) => {
    const names = new Set(one.map((record) => lower(record.wallet)));
    const otherNames = new Set(other.map((record) => lower(record.wallet)));
    // Each side must name every wallet once, or a doubled wallet on one side would pass for the missing one.
    return names.size === one.length && otherNames.size === other.length && names.size === otherNames.size && [...otherNames].every((name) => names.has(name));
  };
  if (!sameWallets(before.records.hopControl, after.records.hopControl) || !sameWallets(before.records.hopRemoved, after.records.hopRemoved)) {
    throw new RangeError('the two runs hold different Hop samples');
  }

  const scores = {
    before: scoreRun(before.records, before.meta, roboRows, key),
    after: scoreRun(after.records, after.meta, roboRows, key),
  };
  const was = new Map(before.records.robo.map((record) => [lower(record.wallet), record.action]));
  const keyWallets = new Set([...key.keys()].map(lower));
  const changed = { wallets: 0, onFarmKey: 0 };
  for (const record of after.records.robo) {
    const wallet = lower(record.wallet);
    const earlier = was.get(wallet);
    if (earlier === undefined || earlier === record.action) continue;
    changed.wallets += 1;
    if (keyWallets.has(wallet)) changed.onFarmKey += 1;
  }
  return { ...scores, changed };
}

const count = (value: number) => value.toLocaleString('en-US');
const percent = (rate: number) => `${(rate * 100).toFixed(2)}%`;
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The comparison as a table for the private scorecard file. Every number is the comparison's own. */
export function runsToMarkdown(comparison: RunComparison): string {
  const { before, after, changed } = comparison;
  const row = (label: string, cell: (run: RunScore) => string) => `| ${label} | ${cell(before)} | ${cell(after)} |`;
  return [
    '# The two full runs, scored the same way',
    '',
    `| Measure | Run of ${before.date} | Run of ${after.date} |`,
    '| --- | --- | --- |',
    row('ROBO wallets screened', (run) => count(run.wallets)),
    row('Settled by code, no model called', (run) => `${count(run.settledByCode)} (${percent(run.settledByCode / run.wallets)})`),
    row('Read by a model', (run) => count(run.reviewedByModel)),
    row('Paths the answers name: settled, hold review, reward review', (run) =>
      run.paths === null ? 'none named' : `${count(run.paths.settled)}, ${count(run.paths.reviewHold)}, ${count(run.paths.reviewReward)}`,
    ),
    row('Tokens in, out', (run) => `${count(run.tokens.input)}, ${count(run.tokens.output)}`),
    row('First answers refused and asked again', (run) => count(run.secondAsks)),
    row('Final answers not accepted by the checks', (run) => count(run.notAccepted)),
    row('Farm key wallets held', (run) => `${count(run.farm.held)} of ${count(run.farm.wallets)} (${percent(run.farm.held / run.farm.wallets)})`),
    row('Families touched, fully held', (run) => `${count(run.farm.families.touched)}, ${count(run.farm.families.fullyHeld)} of ${count(run.farm.families.total)}`),
    row('Other wallets held, excluded', (run) => `${count(run.other.hold)}, ${count(run.other.exclude)} of ${count(run.other.wallets)}`),
    row('SERV credit spent on ROBO', (run) => `${dollars(run.spentCents)}, ${(run.spentCents / run.wallets).toFixed(3)} cents a wallet`),
    row('Hop control sample held', (run) => `${count(run.hopControl.held)} of ${count(run.hopControl.wallets)} (${percent(run.hopControl.rate)}, 95% interval ${percent(run.hopControl.low)} to ${percent(run.hopControl.high)}), asked ${run.hopDate}`),
    row('Hop removed sample held', (run) => `${count(run.hopRemoved.held)} of ${count(run.hopRemoved.wallets)} (${percent(run.hopRemoved.rate)})`),
    '',
    `ROBO wallets whose outcome differs between the runs: ${count(changed.wallets)}, of which ${count(changed.onFarmKey)} are on the farm key.`,
    '',
  ].join('\n');
}
