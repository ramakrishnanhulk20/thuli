// Not covered here: that SERV runs the two script files unchanged, the three model steps between them (the second
// judge, the reason check and the gap writer), how a later step is handed the answer of a step that did not run, and
// whether the advice is any good. The advice is never applied by code (C17), so what these tests hold is its bounds.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isOneLine, isPlainText } from '../src/appeal.ts';
import {
  APPEAL_REVIEW_NO_ROOM_CAUSE,
  APPEAL_REVIEW_REFUSED_CAUSE,
  AppealReviewAnswer,
  AppealReviewInput,
  factsFromRecord,
  fromAppealReview,
  toAppealReviewInput,
} from '../src/appealGraph.ts';
import { computeCeiling } from '../src/ceiling.ts';
import { DECISION_RULES, holdForReview, shareFor, validateDecision } from '../src/decision.ts';
import type { Facts } from '../src/facts.ts';
import { toGraphRecord } from '../src/graph.ts';
import { reasonHashes } from '../src/hex.ts';
import { OUTCOMES, type Outcome } from '../src/outcome.ts';
import { SCREEN_MISMATCH_CAUSE, toScreenInput, type ScreenPath } from '../src/screenGraph.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';
import { computeStart, type FixedRule } from '../src/start.ts';
import {
  chance,
  contextFor,
  facts,
  fits,
  FUZZ_RUNS,
  GOOD_REASON,
  GRAPHS_DIR,
  HASHES,
  LONG_DASH,
  NOT_FETCHED,
  pick,
  randomFacts,
  randomSettings,
  readSchema,
  script,
  seeded,
  strict,
  UNPROVEN_GROUP,
} from './graphFixtures.ts';

interface Recheck {
  input_ok: boolean;
  start_outcome: Outcome;
  start_rule: FixedRule;
  ceiling: Outcome;
  path: ScreenPath;
  allowed_actions: Outcome[];
  fact_lines: string[];
  kind: string;
  reason_is_code_written: boolean;
  appealed: { action: Outcome; rule: string; reason: string };
}
interface ScreenChecks {
  start_outcome: Outcome;
  start_rule: FixedRule;
  ceiling: Outcome;
  path: ScreenPath;
  allowed_actions: Outcome[];
  fact_lines: string[];
  draft: { reason: string };
}

const recheck = await script<(input: unknown) => { result: Recheck; case: string }>('appeal', 'recheck.mjs');
const finalAdvice = await script<(input: unknown) => AppealReviewAnswer>('appeal', 'final-advice.mjs');
const fixedChecks = await script<(input: unknown) => { result: ScreenChecks; case: string }>('screen', 'fixed-checks.mjs');

type Appealed = { action: Outcome; rule: (typeof DECISION_RULES)[number]; reason: string };

function recheckFor(wallet: Facts, settings: Settings, decision: Appealed): { result: Recheck; case: string } {
  return recheck(toAppealReviewInput(wallet, settings, decision));
}

describe('the appeal review code step, recheck.mjs', () => {
  it('holds the fixed checks as the same text as the screening graph step, and gives the same result on 5,000 random wallets', () => {
    const shared = (file: string, end: string): string => {
      const text = readFileSync(path.join(GRAPHS_DIR, file), 'utf8');
      return text.slice(text.indexOf('const OUTCOMES'), text.indexOf(end));
    };
    const fromScreen = shared('screen/fixed-checks.mjs', 'const UNREADABLE_INPUT');
    expect(fromScreen.length).toBeGreaterThan(8_000);
    expect(shared('appeal/recheck.mjs', 'const DECISION_RULES')).toBe(fromScreen);

    const rng = seeded(29);
    for (let run = 0; run < 5_000; run += 1) {
      const settings = randomSettings(rng);
      const wallet = randomFacts(rng);
      const screen = fixedChecks(toScreenInput(wallet, settings)).result;
      const appeal = recheckFor(wallet, settings, { action: 'hold', rule: 'A1', reason: 'Held for review.' }).result;
      for (const field of ['start_outcome', 'start_rule', 'ceiling', 'path', 'allowed_actions', 'fact_lines'] as const) {
        expect(appeal[field]).toEqual(screen[field]);
      }
    }
  });

  it('recognises exactly the decisions Thuli can store for a wallet, and calls every other one inconsistent (C12)', () => {
    const rng = seeded(31);
    const kinds = new Set<string>();
    for (let run = 0; run < 4_000; run += 1) {
      const settings = randomSettings(rng);
      const wallet = randomFacts(rng);
      const context = contextFor(wallet, settings);
      // A reply that is not JSON is held under A1 for any wallet, a burst wallet included, where every other bad reply is
      // replaced by the code's own partial instead.
      const unreadable = validateDecision('not json', context).decision;
      const storable = new Set<string>([`${unreadable.action} ${unreadable.rule}`]);
      for (const action of OUTCOMES) {
        for (const rule of DECISION_RULES) {
          const reply = { action, shareBps: shareFor(action, settings), rule, reason: GOOD_REASON, citedTxs: [], paidHops: 0 };
          const { decision } = validateDecision(reply, context);
          storable.add(`${decision.action} ${decision.rule}`);
        }
      }
      for (const action of OUTCOMES) {
        for (const rule of DECISION_RULES) {
          const { result } = recheckFor(wallet, settings, { action, rule, reason: GOOD_REASON });
          expect(`${action} ${rule} ${result.kind !== 'inconsistent'}`).toBe(`${action} ${rule} ${storable.has(`${action} ${rule}`)}`);
          kinds.add(result.kind);
        }
      }
      const doubted = recheckFor(wallet, settings, { action: 'hold', rule: 'A1', reason: holdForReview('the model reply was not valid JSON').decision.reason });
      expect(doubted.result.kind).toBe(context.start.rule === 'A1' ? 'fixed_by_code' : 'held_on_doubt');
    }
    expect([...kinds].sort()).toEqual(['fixed_by_code', 'held_on_doubt', 'inconsistent', 'judged']);
  });

  it('sends only a judged decision to the second judge, and a code-written reason to no model at all', () => {
    const burst = facts({ fundingBurst: { wallets: 5000 } });
    const written = fixedChecks(toScreenInput(burst, DEFAULT_SETTINGS)).result.draft.reason;
    const settled = recheckFor(burst, DEFAULT_SETTINGS, { action: 'partial', rule: 'A8', reason: written });
    expect(settled.case).toBe('no_review');
    expect(settled.result).toMatchObject({ kind: 'fixed_by_code', reason_is_code_written: true });

    const modelWritten = recheckFor(burst, DEFAULT_SETTINGS, { action: 'partial', rule: 'A8', reason: 'A8: funded in a burst of 5000 wallets.' });
    expect(modelWritten.case).toBe('check_reason');
    expect(modelWritten.result).toMatchObject({ kind: 'fixed_by_code', reason_is_code_written: false });

    const grouped = facts({ group: UNPROVEN_GROUP });
    expect(recheckFor(grouped, DEFAULT_SETTINGS, { action: 'hold', rule: 'A4', reason: GOOD_REASON }).case).toBe('judged');
    expect(recheckFor(grouped, DEFAULT_SETTINGS, { action: 'partial', rule: 'B2', reason: GOOD_REASON }).case).toBe('judged');
    expect(recheckFor(grouped, DEFAULT_SETTINGS, { action: 'full', rule: 'A9', reason: GOOD_REASON })).toMatchObject({
      case: 'no_review',
      result: { kind: 'inconsistent' },
    });
  });

  it('gives no review to an input it cannot read (C11)', () => {
    const good = toAppealReviewInput(facts(), DEFAULT_SETTINGS, { action: 'full', rule: 'A9', reason: GOOD_REASON });
    const broken: unknown[] = [
      null,
      { ...good, decision: null },
      { ...good, decision: { ...good.decision, action: 'pay' } },
      { ...good, decision: { ...good.decision, rule: 'C1' } },
      { ...good, decision: { ...good.decision, reason: 'x'.repeat(281) } },
      { ...good, record: { ...good.record, tx_count: -3 } },
    ];
    for (const input of broken) {
      const { result, case: next } = recheck(input);
      expect(next).toBe('no_review');
      expect(result.input_ok).toBe(false);
      expect(finalAdvice({ recheck: result, evidence_tx_hashes: [] }).refused).toBe('bad_input');
    }
  });
});

describe('the appeal review output step, final-advice.mjs', () => {
  const texts: (string | null)[] = [
    GOOD_REASON,
    'The group shares one exchange and nothing else links these wallets.',
    `The sweep in ${HASHES[0]} went to a collector other claim wallets use.`,
    `See ${NOT_FETCHED}.`,
    `Paid by 0x${'11'.repeat(20)}.`,
    'Read https://example.com first.',
    `Ordinary ${LONG_DASH} nothing to see.`,
    'x'.repeat(281),
    '',
    null,
  ];

  it('never advises a reversal the code leaves no room for, and shows an owner only text that passes Thuli\'s own checks (C12, C13, C17)', () => {
    const rng = seeded(37);
    const seen = new Set<string>();
    let answered = 0;
    for (let run = 0; run < FUZZ_RUNS; run += 1) {
      const settings = randomSettings(rng);
      const wallet = randomFacts(rng);
      const context = contextFor(wallet, settings);
      const reply = {
        action: pick(rng, OUTCOMES),
        rule: pick(rng, DECISION_RULES),
        reason: GOOD_REASON,
        citedTxs: [],
        paidHops: 0,
        shareBps: 0,
      };
      // Half the appealed decisions are ones Thuli would really store for this wallet; the rest are arbitrary.
      const stored = validateDecision({ ...reply, shareBps: shareFor(reply.action, settings) }, context).decision;
      const appealed: Appealed = chance(rng, 0.5) ? { action: stored.action, rule: stored.rule, reason: stored.reason } : { action: reply.action, rule: reply.rule, reason: GOOD_REASON };
      const checked = recheckFor(wallet, settings, appealed).result;
      const answer = finalAdvice({
        recheck: checked,
        evidence_tx_hashes: wallet.evidenceTxs,
        second_action: chance(rng, 0.6) ? pick(rng, [...checked.allowed_actions, 'cannot_tell']) : pick(rng, [...OUTCOMES, 'pay_everything', null]),
        grounds: chance(rng, 0.6) ? pick(rng, texts.slice(0, 2)) : pick(rng, texts),
        reason_check: pick(rng, ['backed', 'not_backed', 'maybe', null]),
        gap: pick(rng, texts),
      });
      expect(AppealReviewAnswer.safeParse(answer).success).toBe(true);
      const ours = { start: context.start, ceiling: context.ceiling, evidenceTxs: wallet.evidenceTxs, appealed: appealed.action };
      const read = fromAppealReview(JSON.stringify(answer), ours);
      if (answer.refused !== null) {
        expect(read).toEqual({ ok: false, cause: APPEAL_REVIEW_REFUSED_CAUSE });
        continue;
      }
      answered += 1;
      if (!read.ok) return expect.fail(`fromAppealReview refused an answer the graph let through: ${read.cause}`);
      for (const text of [answer.reason, ...(answer.gap === null ? [] : [answer.gap])]) {
        expect(text.length).toBeLessThanOrEqual(280);
        expect(isPlainText(text) && isOneLine(text)).toBe(true);
        const named = reasonHashes(text);
        expect(named.ok && named.hashes.every((hash) => wallet.evidenceTxs.includes(hash))).toBe(true);
      }
      if (answer.advice === 'reverse') {
        // Something more generous than the appealed action must exist inside the ceiling Thuli computed itself.
        expect(OUTCOMES.indexOf(context.ceiling)).toBeLessThan(OUTCOMES.indexOf(appealed.action));
        if (answer.second_action !== null) {
          expect(checked.allowed_actions).toContain(answer.second_action);
          expect(OUTCOMES.indexOf(answer.second_action)).toBeLessThan(OUTCOMES.indexOf(appealed.action));
        }
      }
      if (answer.kind !== 'judged') expect(answer.second_action).toBeNull();
      seen.add(`${answer.kind} ${answer.advice}`);
    }
    expect(answered).toBeGreaterThan(8_000);
    for (const pair of ['judged reverse', 'judged uphold', 'judged unclear', 'fixed_by_code uphold', 'fixed_by_code unclear', 'held_on_doubt reverse', 'inconsistent unclear']) {
      expect([...seen]).toContain(pair);
    }
  });

  it('upholds a code-settled decision with no model step, and says what the code allows', () => {
    const burst = facts({ fundingBurst: { wallets: 5000 } });
    const written = fixedChecks(toScreenInput(burst, DEFAULT_SETTINGS)).result.draft.reason;
    const checked = recheckFor(burst, DEFAULT_SETTINGS, { action: 'partial', rule: 'A8', reason: written }).result;
    expect(finalAdvice({ recheck: checked, evidence_tx_hashes: burst.evidenceTxs })).toEqual({
      advice: 'uphold',
      reason:
        'Rule A8 set this outcome in code and no review step could move it. The reason given matches the record. The most the code allows for this wallet is partial.',
      kind: 'fixed_by_code',
      start_outcome: 'partial',
      start_rule: 'A8',
      code_allows: 'partial',
      second_action: null,
      reason_backed: true,
      gap: null,
      refused: null,
    });
  });

  it('advises a reversal when the second judge would give more, an uphold when it would not, and never lowers', () => {
    const grouped = facts({ group: UNPROVEN_GROUP });
    const held = recheckFor(grouped, DEFAULT_SETTINGS, { action: 'hold', rule: 'A4', reason: GOOD_REASON }).result;
    const GAP = 'The reason names a sweep the record does not show.';
    const judged = (second: string, check: string, gap: string | null = check === 'not_backed' ? GAP : null) =>
      finalAdvice({ recheck: held, evidence_tx_hashes: grouped.evidenceTxs, second_action: second, grounds: GOOD_REASON, reason_check: check, gap });
    expect(judged('partial', 'backed')).toMatchObject({ advice: 'reverse', second_action: 'partial', reason: GOOD_REASON, gap: null });
    expect(judged('hold', 'backed')).toMatchObject({ advice: 'uphold', second_action: 'hold', reason_backed: true });
    expect(judged('hold', 'not_backed')).toMatchObject({ advice: 'unclear', reason_backed: false, gap: GAP });
    // The reason check picks its route and names its outcome separately. A gap in hand means the not_backed route ran,
    // so the word "backed" beside it does not make the reason backed, and neither does a not_backed word with no gap.
    expect(judged('hold', 'backed', GAP)).toMatchObject({ advice: 'unclear', reason_backed: false, gap: GAP });
    expect(judged('hold', 'not_backed', null)).toMatchObject({ advice: 'unclear', reason_backed: false, gap: null });
    expect(judged('partial', 'backed', GAP)).toMatchObject({ advice: 'reverse', reason_backed: false, gap: GAP });
    expect(judged('cannot_tell', 'backed')).toMatchObject({ advice: 'unclear', second_action: null });
    expect(judged('exclude', 'backed').refused).toBe('second_not_allowed');

    const raised = recheckFor(grouped, DEFAULT_SETTINGS, { action: 'partial', rule: 'B2', reason: GOOD_REASON }).result;
    const stricter = finalAdvice({ recheck: raised, evidence_tx_hashes: [], second_action: 'hold', grounds: GOOD_REASON, reason_check: 'backed', gap: null });
    expect(stricter).toMatchObject({ advice: 'uphold', second_action: 'hold' });
  });

  it('tells the owner when a hold came from a failed screening and not from the facts', () => {
    const clean = facts();
    const doubted = recheckFor(clean, DEFAULT_SETTINGS, { action: 'hold', rule: 'A1', reason: 'Held for review: the model reply was not valid JSON.' }).result;
    expect(finalAdvice({ recheck: doubted, evidence_tx_hashes: [] })).toMatchObject({
      advice: 'reverse',
      kind: 'held_on_doubt',
      reason: "This hold came from a screening that could not finish its own checks, not from the wallet's facts. On the record, the fixed checks give full under rule A9.",
    });
  });
});

describe('fromAppealReview', () => {
  const grouped = facts({ group: UNPROVEN_GROUP });
  const context = contextFor(grouped, DEFAULT_SETTINGS);
  const ours = { start: context.start, ceiling: context.ceiling, evidenceTxs: grouped.evidenceTxs, appealed: 'hold' as const };
  const held = recheckFor(grouped, DEFAULT_SETTINGS, { action: 'hold', rule: 'A4', reason: GOOD_REASON }).result;
  const good = finalAdvice({ recheck: held, evidence_tx_hashes: grouped.evidenceTxs, second_action: 'partial', grounds: GOOD_REASON, reason_check: 'backed', gap: null });

  it('reads a good review as advice and nothing that could be applied (C17)', () => {
    expect(fromAppealReview(good, ours)).toEqual({
      ok: true,
      review: { advice: 'reverse', reason: GOOD_REASON, kind: 'judged', secondAction: 'partial', reasonBacked: true, gap: null },
    });
  });

  it("refuses a review whose start or ceiling is not Thuli's own (C12)", () => {
    for (const bent of [{ ...good, start_rule: 'A9' }, { ...good, start_outcome: 'full' }, { ...good, code_allows: 'hold' }]) {
      expect(fromAppealReview(bent, ours)).toEqual({ ok: false, cause: SCREEN_MISMATCH_CAUSE });
    }
  });

  it('refuses a reversal with no room above the appealed action, and a second outcome above our ceiling, whatever the graph let through (C65)', () => {
    expect(context.ceiling).toBe('full');
    expect(fromAppealReview(good, { ...ours, appealed: 'full' })).toEqual({ ok: false, cause: APPEAL_REVIEW_NO_ROOM_CAUSE });
    // The same answer for a wallet our own code caps at partial: the reversal has room above a hold and none above a
    // partial, and a second judge who says full is above the cap whatever the advice is.
    const capped = { ...ours, ceiling: 'partial' as const };
    const cappedAnswer = { ...good, code_allows: 'partial' };
    expect(fromAppealReview(cappedAnswer, capped).ok).toBe(true);
    expect(fromAppealReview(cappedAnswer, { ...capped, appealed: 'partial' })).toEqual({ ok: false, cause: APPEAL_REVIEW_NO_ROOM_CAUSE });
    for (const advice of ['reverse', 'uphold', 'unclear']) {
      expect(fromAppealReview({ ...cappedAnswer, advice, second_action: 'full' }, capped)).toEqual({ ok: false, cause: APPEAL_REVIEW_NO_ROOM_CAUSE });
    }
    expect(fromAppealReview({ ...cappedAnswer, advice: 'uphold', second_action: 'hold' }, { ...capped, appealed: 'partial' }).ok).toBe(true);
  });

  it('refuses a review whose text an owner should not be shown, whatever the graph itself let through (C13, C33)', () => {
    const cause = 'the appeal review wrote a text that is not plain, is too long or cites a transaction Thuli did not fetch';
    for (const reason of ['', 'x'.repeat(281), 'See https://example.com', `Line one\nline two`, `See ${NOT_FETCHED}.`, `Ordinary​wallet.`]) {
      expect(fromAppealReview({ ...good, reason }, ours)).toEqual({ ok: false, cause });
    }
    expect(fromAppealReview({ ...good, gap: '<b>look</b>' }, ours)).toEqual({ ok: false, cause });
    expect(fromAppealReview({ ...good, second_action: 'pay_everything' }, ours)).toEqual({ ok: false, cause: 'the model reply did not match the answer format' });
  });
});

describe('factsFromRecord', () => {
  const funderOf = (wallet: Facts) =>
    wallet.firstFunder === null ? null : { address: wallet.firstFunder.address, hopsTraced: wallet.firstFunder.hopsTraced };
  const appealed = { action: 'hold', rule: 'A4', reason: GOOD_REASON } as const;

  it('rebuilds facts with the start, the ceiling and the kept record of the screened ones, on 20,000 random wallets (C12)', () => {
    const rng = seeded(43);
    let excluded = 0;
    for (let run = 0; run < FUZZ_RUNS; run += 1) {
      const settings = randomSettings(rng);
      const wallet = randomFacts(rng);
      const start = computeStart(wallet, settings);
      const kept = toGraphRecord(wallet, start);
      const rebuilt = factsFromRecord(kept, funderOf(wallet)) as Facts;
      expect(rebuilt).not.toBeNull();
      expect(computeStart(rebuilt, settings)).toEqual(start);
      expect(computeCeiling(rebuilt, settings).ceiling).toBe(computeCeiling(wallet, settings).ceiling);
      expect(toGraphRecord(rebuilt, start)).toEqual(kept);
      // The review graph's own code step must read the rebuilt wallet as it would have read the screened one.
      expect(recheck(toAppealReviewInput(rebuilt, settings, appealed)).result).toEqual(recheck(toAppealReviewInput(wallet, settings, appealed)).result);
      if (start.rule === 'A3') excluded += 1;
    }
    expect(excluded).toBeGreaterThan(200);
  });

  it('counts the group evidence as exclude-grade exactly when the kept start is A3', () => {
    const proven = { size: 9, sameFunderWithinWindow: 9, sweptToSharedCollector: true, authoredEvidence: true, linkedByWallet: true };
    const tooSmall = facts({ group: { ...proven, size: 3 } });
    const unread = facts({ group: proven, walletAgeDays: null, missing: ['walletAgeDays'] });
    const excludedWallet = facts({ group: proven });
    for (const [wallet, rule, graded] of [[tooSmall, 'A9', false], [unread, 'A1', false], [excludedWallet, 'A3', true]] as const) {
      const start = computeStart(wallet, DEFAULT_SETTINGS);
      expect(start.rule).toBe(rule);
      const rebuilt = factsFromRecord(toGraphRecord(wallet, start), funderOf(wallet));
      expect(rebuilt?.group?.authoredEvidence).toBe(graded);
      expect(computeCeiling(rebuilt as Facts, DEFAULT_SETTINGS).ceiling).toBe(computeCeiling(wallet, DEFAULT_SETTINGS).ceiling);
    }
  });

  it('gives nothing when the record and the kept funder disagree on whether there is one', () => {
    const funded = facts();
    const unfunded = facts({ firstFunder: null });
    const start = computeStart(funded, DEFAULT_SETTINGS);
    expect(factsFromRecord(toGraphRecord(funded, start), null)).toBeNull();
    expect(factsFromRecord(toGraphRecord(unfunded, start), funderOf(funded))).toBeNull();
    expect(factsFromRecord(toGraphRecord(unfunded, start), null)).toEqual(unfunded);
  });
});

describe('the appeal review schema files', () => {
  it('are strict, and name exactly the fields the core shapes have', () => {
    const input = readSchema('appeal', 'input.schema.json');
    const output = readSchema('appeal', 'output.schema.json');
    expect(strict(input) && strict(output)).toBe(true);
    expect(input.properties?.record).toEqual(readSchema('screen', 'input.schema.json').properties?.record);
    expect(input.properties?.settings).toEqual(readSchema('screen', 'input.schema.json').properties?.settings);
    expect(Object.keys(input.properties?.decision?.properties ?? {}).sort()).toEqual(Object.keys(AppealReviewInput.shape.decision.shape).sort());
    expect(Object.keys(output.properties ?? {}).sort()).toEqual(Object.keys(AppealReviewAnswer.shape).sort());
  });

  it('accept every input Thuli builds and every answer the output step gives, on 5,000 random wallets', () => {
    const input = readSchema('appeal', 'input.schema.json');
    const output = readSchema('appeal', 'output.schema.json');
    const rng = seeded(41);
    for (let run = 0; run < 5_000; run += 1) {
      const settings = randomSettings(rng);
      const wallet = randomFacts(rng);
      const built = toAppealReviewInput(wallet, settings, { action: pick(rng, OUTCOMES), rule: pick(rng, DECISION_RULES), reason: GOOD_REASON });
      expect(fits(built, input)).toBe(true);
      const checked = recheck(built).result;
      const answer = finalAdvice({ recheck: checked, evidence_tx_hashes: wallet.evidenceTxs, second_action: pick(rng, checked.allowed_actions), grounds: GOOD_REASON, reason_check: 'backed', gap: null });
      expect(fits(answer, output)).toBe(true);
    }
  });
});
