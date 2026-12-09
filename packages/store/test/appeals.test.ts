// Not covered here: truly parallel connections. PGlite runs one statement at a time, so the calls started together with
// Promise.all interleave transaction by transaction; they prove each appeal and settlement is decided inside one
// transaction under the campaign's lock or inside one statement, not that the locks hold between two connections. Set
// STORE_TEST_URL to a throwaway Postgres database to run every test below there too; that run empties every Thuli table
// in it. The appeal's signature is stored as given: checking it is core's checkAppeal. Reppo, the worker that calls it,
// and the routes and commands that call these functions are not here.
import { readFile } from 'node:fs/promises';
import { appealTextHash, parseAddress, type Outcome } from '@thuli/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addAppeal,
  APPEAL_DECISION_CHANGED,
  APPEAL_LOOKUP_EXPIRED,
  APPEAL_LOOKUP_MAX_SECONDS,
  APPEAL_MAYBE_PAID,
  APPEAL_REVIEW_MAX_TRIES,
  APPEAL_REVIEW_NO_ANSWER,
  APPEAL_REVIEW_NO_RECORD,
  APPEALS_DAY_COUNTER,
  APPEALS_DAY_MAX,
  APPEALS_PER_CAMPAIGN_DAY,
  appealStanding,
  campaignAppealsCounter,
  clearAppealSubmitting,
  countUnclearSubmit,
  endAppealReview,
  getAppeal,
  markAppealSubmitting,
  markAppealUnchecked,
  noteAppealEval,
  ownerAppeals,
  recordAppealCheck,
  recordAppealReview,
  releaseAppeal,
  sameDecision,
  settleAppeal,
  settleRefusal,
  takeAppeal,
  takeAppealReview,
  type AppealInput,
  type AppealReviewRecord,
} from '../src/appeals.ts';
import {
  addAsk,
  board,
  counts,
  createCampaign,
  decideAsk,
  getAsk,
  releaseAsk,
  requeueFailedAsk,
  slotHolders,
  takeAsk,
  type CampaignInput,
} from '../src/campaigns.ts';
import { connectPostgres, openMemoryDb, StoreError, type Db } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';

const REAL_URL = process.env.STORE_TEST_URL;
const TARGETS = [
  { name: 'in-memory PGlite', open: openMemoryDb },
  {
    name: 'Postgres at STORE_TEST_URL',
    open: REAL_URL === undefined || REAL_URL === '' ? undefined : async () => connectPostgres(REAL_URL, { max: 10 }),
  },
];

const NOW = new Date('2026-11-11T12:00:00.000Z');
const CAMPAIGN = 'demo';
const SIGNATURE = `0x${'ab'.repeat(65)}`;
const APPEAL_SIGNATURE = `0x${'cd'.repeat(65)}`;
const TEXT = 'This wallet is mine alone; the shared funder is an exchange I use.';
const OWNER_NOTE = 'Checked by hand: one person.';
const RECORD = { walletAgeDays: 400, txCount: 90, firstFunderKind: 'exchange', groupSize: null };
const PUBLIC_APPEAL_KEYS = ['checkStatus', 'checkedAt', 'filedAt', 'newAction', 'outcome', 'reppoEvalId', 'reppoNote', 'reppoRoute', 'review', 'settledAt'];
const FACTS = { ageDays: 400, txCount: 90, accountType: 'eoa', funder: null, burstWallets: null, groupSize: null, missing: [] };

function plus(seconds: number): Date {
  return new Date(NOW.getTime() + seconds * 1000);
}

function wallet(n: number): string {
  return parseAddress(`0x${'abcdef'.repeat(6)}${n.toString(16).padStart(4, '0')}`);
}

function terms(overrides: Partial<CampaignInput> = {}): CampaignInput {
  return {
    id: CAMPAIGN,
    name: 'Thuli demo',
    chain: 84532,
    vault: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    token: wallet(9001),
    owner: wallet(9002),
    agent: wallet(9003),
    rewardPerWallet: '1000000',
    perWalletCap: '1000000',
    partialShareBps: 5000,
    maxSlots: 20,
    rulebook: 2,
    settings: {},
    status: 'open',
    opensAt: plus(-3_600),
    closesAt: plus(86_400),
    createdAt: plus(-7_200),
    ...overrides,
  };
}

function appeal(n: number, overrides: Partial<AppealInput> = {}): AppealInput {
  const text = overrides.text ?? TEXT;
  return { campaignId: CAMPAIGN, wallet: wallet(n), text, textHash: appealTextHash(text), signedAt: 1_800_000_000, signature: APPEAL_SIGNATURE, ...overrides };
}

const key = (n: number, campaignId = CAMPAIGN) => ({ campaignId, wallet: wallet(n) });

for (const { name, open } of TARGETS) {
  describe.skipIf(open === undefined)(`appeals on ${name}`, () => {
    let db: Db;
    beforeAll(async () => {
      db = await (open ?? openMemoryDb)();
      await migrate(db);
    });
    beforeEach(async () => {
      await db.query('TRUNCATE appeals, claim_relays, list_versions, asks, campaigns, day_counts');
    });
    afterAll(async () => {
      await db.close();
    });

    /** Adds wallet n's ask and decides it at once, so it is the only ask waiting when it is taken. */
    async function decided(
      n: number,
      action: Outcome,
      options: { record?: Record<string, unknown>; campaignId?: string; facts?: Record<string, unknown> } = {},
    ): Promise<{ slot: number | null } | null> {
      const campaignId = options.campaignId ?? CAMPAIGN;
      expect(await addAsk(db, { campaignId, wallet: wallet(n), signedAt: 1_800_000_000, signature: SIGNATURE }, NOW)).toBe('queued');
      expect(await takeAsk(db, NOW, 60, 3)).toMatchObject({ wallet: wallet(n) });
      return decideAsk(
        db,
        {
          campaignId,
          wallet: wallet(n),
          action,
          shareBps: { full: 10_000, partial: 5_000, hold: 0, exclude: 0 }[action],
          rule: action === 'exclude' ? 'A3' : 'A9',
          reason: `Decided ${action} on the funder trail.`,
          citedTxs: [],
          notChecked: [],
          facts: { ...FACTS, ...options.facts },
          servRequestId: 'run-1',
          ...(options.record === undefined ? {} : { record: options.record }),
        },
        NOW,
      );
    }

    async function failed(n: number): Promise<void> {
      expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: wallet(n), signedAt: 1_800_000_000, signature: SIGNATURE }, NOW)).toBe('queued');
      expect(await takeAsk(db, NOW, 60, 3)).toMatchObject({ wallet: wallet(n) });
      expect(await releaseAsk(db, CAMPAIGN, wallet(n), NOW, 1)).toBe('failed');
    }

    async function dayCount(): Promise<number> {
      const [row] = await db.query<{ count: number }>('SELECT count FROM day_counts WHERE name = $1', [APPEALS_DAY_COUNTER]);
      return row?.count ?? 0;
    }

    async function askRow(n: number) {
      const [row] = await db.query(
        'SELECT status, action, share_bps, rule, reason, slot, reversed_by_appeal FROM asks WHERE campaign_id = $1 AND wallet = $2',
        [CAMPAIGN, wallet(n)],
      );
      return row;
    }

    /**
     * Stands in for a failed ask that was requeued while it had an appeal, before requeueFailedAsk refused that: the old
     * requeue's own statement, then a screening that approves it. Returns decideAsk's answer.
     */
    async function requeuedBeforeTheRule(n: number, at: Date) {
      await db.query(
        `UPDATE asks SET status = 'queued', attempts = 0, retry_at = NULL, lease_until = NULL, action = NULL, share_bps = NULL,
                rule = NULL, reason = NULL, cited_txs = NULL, not_checked = NULL, facts = NULL, serv_request_id = NULL, decided_at = NULL
          WHERE campaign_id = $1 AND wallet = $2 AND status = 'failed'`,
        [CAMPAIGN, wallet(n)],
      );
      expect(await takeAsk(db, at, 60, 3)).toMatchObject({ wallet: wallet(n) });
      return decideAsk(
        db,
        { campaignId: CAMPAIGN, wallet: wallet(n), action: 'full', shareBps: 10_000, rule: 'A9', reason: 'Approved.', citedTxs: [], notChecked: [], facts: FACTS, servRequestId: null },
        at,
      );
    }

    it('C11: addAppeal queues an appeal on a hold, an exclusion, a partial or a failed ask, keeping what was appealed', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await decided(2, 'exclude')).toEqual({ slot: null });
      expect(await decided(3, 'partial')).toEqual({ slot: 1 });
      await failed(4);
      for (const n of [1, 2, 3, 4]) expect(await addAppeal(db, appeal(n, { wallet: wallet(n).toLowerCase() }), plus(n))).toBe('queued');
      const rows = await ownerAppeals(db, CAMPAIGN);
      expect(rows.map((row) => [row.wallet, row.appealedAction, row.appealedRule, row.text, row.checkStatus, row.outcome])).toEqual([
        [wallet(1), 'hold', 'A9', TEXT, 'queued', 'open'],
        [wallet(2), 'exclude', 'A3', TEXT, 'queued', 'open'],
        [wallet(3), 'partial', 'A9', TEXT, 'queued', 'open'],
        [wallet(4), 'hold', 'A1', TEXT, 'queued', 'open'],
      ]);
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toEqual({
        filedAt: plus(1),
        checkStatus: 'queued',
        reppoRoute: null,
        reppoNote: null,
        reppoEvalId: null,
        checkedAt: null,
        outcome: 'open',
        newAction: null,
        settledAt: null,
        review: null,
      });
      expect(await getAppeal(db, CAMPAIGN, wallet(9))).toBeNull();
    });

    it('C24, C42: addAppeal answers unknown, undecided, approved and exists without a day count, and busy past the ceiling', async () => {
      expect(APPEALS_DAY_MAX).toBe(20);
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await decided(2, 'full')).toEqual({ slot: 1 });
      expect(await decided(3, 'hold')).toEqual({ slot: null });
      expect(await decided(4, 'hold')).toEqual({ slot: null });
      expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: wallet(5), signedAt: 1, signature: SIGNATURE }, plus(-2))).toBe('queued');
      expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: wallet(6), signedAt: 1, signature: SIGNATURE }, plus(-1))).toBe('queued');
      expect(await takeAsk(db, NOW, 60, 3)).toMatchObject({ wallet: wallet(5) });

      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await dayCount()).toBe(1);
      const answers = [
        await addAppeal(db, appeal(9), NOW),
        await addAppeal(db, appeal(1, { campaignId: 'missing' }), NOW),
        await addAppeal(db, appeal(5), NOW),
        await addAppeal(db, appeal(6), NOW),
        await addAppeal(db, appeal(2), NOW),
        await addAppeal(db, appeal(1, { text: 'A second, different appeal.' }), NOW),
      ];
      expect(answers).toEqual(['unknown', 'unknown', 'undecided', 'undecided', 'approved', 'exists']);
      expect(await dayCount()).toBe(1);
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => row.text)).toEqual([TEXT]);

      // Stands in for the appeals other campaigns took today.
      await db.query('UPDATE day_counts SET count = $1 WHERE name = $2', [APPEALS_DAY_MAX - 1, APPEALS_DAY_COUNTER]);
      expect(await addAppeal(db, appeal(3), NOW)).toBe('queued');
      expect(await addAppeal(db, appeal(4), NOW)).toBe('busy');
      expect(await addAppeal(db, appeal(3), NOW)).toBe('exists');
      expect(await dayCount()).toBe(APPEALS_DAY_MAX);
      expect(await getAppeal(db, CAMPAIGN, wallet(4))).toBeNull();
      expect(await addAppeal(db, appeal(4), new Date('2026-11-12T00:00:00.000Z'))).toBe('queued');
    });

    it('addAppeal refuses text, a hash or a signature it would not store, before writing anything', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      const refused: Partial<AppealInput>[] = [
        { text: '', textHash: appealTextHash('') },
        { text: 'x'.repeat(1_001), textHash: appealTextHash('x'.repeat(1_001)) },
        { text: 'See https://evil.example', textHash: appealTextHash('See https://evil.example') },
        { textHash: appealTextHash('some other text') },
        { textHash: 'not a hash' },
        ...['one\ntwo', 'one\ttwo', 'one\rtwo', 'one\u2028two', 'one\u2029two', 'one\u0085two', 'one\u000btwo'].map((line) => ({ text: line, textHash: appealTextHash(line) })),
        { signature: '0x1234' },
        { signedAt: 1.5 },
      ];
      for (const overrides of refused) await expect(addAppeal(db, appeal(1, overrides), NOW)).rejects.toThrow(StoreError);
      expect(await ownerAppeals(db, CAMPAIGN)).toEqual([]);
      expect(await dayCount()).toBe(0);
      expect(await addAppeal(db, appeal(1, { text: 'x'.repeat(1_000) }), NOW)).toBe('queued');
    });

    it('C42: ten appeals from one wallet started together give exactly one queued, and the first stands', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, index) => addAppeal(db, appeal(1, { text: `Appeal number ${index}.` }), NOW)),
      );
      expect(results.filter((result) => result === 'queued')).toHaveLength(1);
      expect(results.filter((result) => result === 'exists')).toHaveLength(9);
      expect(await ownerAppeals(db, CAMPAIGN)).toHaveLength(1);
      expect(await dayCount()).toBe(1);
    });

    it('C41: takeAppeal never hands one appeal to two takers, and hands back the ask it judges', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await decided(2, 'partial')).toEqual({ slot: 1 });
      await failed(3);
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      const taken = await Promise.all(Array.from({ length: 5 }, () => takeAppeal(db, plus(10), 300, 6)));
      const appeals = taken.filter((item) => item !== null);
      expect(appeals).toHaveLength(3);
      expect(new Set(appeals.map((item) => item.wallet))).toEqual(new Set([1, 2, 3].map(wallet)));
      expect(appeals.find((item) => item.wallet === wallet(1))).toEqual({
        campaignId: CAMPAIGN,
        wallet: wallet(1),
        attempts: 1,
        leaseUntil: plus(310),
        reppoEvalId: null,
        submitStarted: false,
        unclearSubmits: 0,
        appealedAction: 'hold',
        appealedRule: 'A9',
        action: 'hold',
        rule: 'A9',
        reason: 'Decided hold on the funder trail.',
        record: RECORD,
      });
      expect(appeals.find((item) => item.wallet === wallet(3))).toMatchObject({ action: 'hold', rule: 'A1', record: null });
      expect(await takeAppeal(db, plus(309), 300, 6)).toBeNull();
      expect((await getAppeal(db, CAMPAIGN, wallet(1)))?.checkStatus).toBe('checking');
      // An expired lease is taken again, with one more attempt.
      expect(await takeAppeal(db, plus(310), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 2 });
      await expect(takeAppeal(db, NOW, 0, 6)).rejects.toThrow(StoreError);
      await expect(takeAppeal(db, NOW, 60, 0)).rejects.toThrow(StoreError);
    });

    it('C23: an unfinished evaluation id is kept across a release, so the same evaluation is looked up and never sent twice', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await noteAppealEval(db, key(1), 'eval_1', NOW)).toBe(false);
      expect((await takeAppeal(db, plus(1), 300, 6))?.reppoEvalId).toBeNull();
      await expect(noteAppealEval(db, key(1), 'not an id!', plus(2))).rejects.toThrow(StoreError);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(2))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(2))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_2', plus(2))).toBe(false);
      for (const bad of [-1, 1.5, 86_401]) await expect(releaseAppeal(db, key(1), plus(3), 6, bad)).rejects.toThrow(StoreError);
      expect(await releaseAppeal(db, key(1), plus(3), 6, 30)).toBe('queued');
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toMatchObject({ checkStatus: 'queued', reppoEvalId: 'eval_1' });
      expect(await takeAppeal(db, plus(32), 300, 6)).toBeNull();
      expect(await takeAppeal(db, plus(33), 300, 6)).toMatchObject({ attempts: 2, reppoEvalId: 'eval_1' });

      for (const bad of [
        { evalId: 'eval_1', route: 'maybe', note: null, creditsCharged: 3 },
        { evalId: 'eval_1', route: 'ship', note: 'x'.repeat(281), creditsCharged: 3 },
        { evalId: 'eval_1', route: 'ship', note: '<b>fine</b>', creditsCharged: 3 },
        { evalId: 'eval_1', route: 'ship', note: null, creditsCharged: -1 },
      ]) {
        await expect(recordAppealCheck(db, key(1), bad as Parameters<typeof recordAppealCheck>[2], plus(40))).rejects.toThrow(StoreError);
      }
      const note = 'The hold rests on a funder count alone.';
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_1', route: 'block', note, creditsCharged: 4 }, plus(40))).toBe(true);
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_1', route: 'ship', note: null, creditsCharged: 4 }, plus(41))).toBe(false);
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toMatchObject({
        checkStatus: 'checked',
        reppoRoute: 'block',
        reppoNote: note,
        reppoEvalId: 'eval_1',
        checkedAt: plus(40),
        outcome: 'open',
      });
      expect(await takeAppeal(db, plus(10_000), 300, 6)).toBeNull();
      expect(await counts(db, CAMPAIGN)).toMatchObject({ appeals: { filed: 1, checked: 1, block: 1, reversed: 0 } });
    });

    it('C23: a paid check whose route Thuli does not know is still checked, shows reppoRoute null, and is never sent again', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1) });
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_3', route: null, note: null, creditsCharged: 4 }, plus(2))).toBe(true);
      const shown = {
        filedAt: NOW,
        checkStatus: 'checked',
        reppoRoute: null,
        reppoNote: null,
        reppoEvalId: 'eval_3',
        checkedAt: plus(2),
        outcome: 'open',
        newAction: null,
        settledAt: null,
        review: null,
      };
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toEqual(shown);
      expect((await getAsk(db, CAMPAIGN, wallet(1)))?.appeal).toEqual(shown);
      expect((await board(db, CAMPAIGN, 10)).find((row) => row.wallet === wallet(1))?.appeal).toEqual(shown);
      expect(await takeAppeal(db, plus(10_000), 300, 6)).toBeNull();
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_3', route: 'ship', note: null, creditsCharged: 4 }, plus(3))).toBe(false);
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'checked', reppoRoute: null, creditsCharged: 4 });
      expect(await counts(db, CAMPAIGN)).toMatchObject({ appeals: { filed: 1, checked: 1, block: 0, reversed: 0 } });
    });

    it("C34, C40: Reppo's score, decision and confidence are kept as given for the owner and are in no public view", async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      for (const n of [1, 2]) expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(n) });
      const verdict = { score: 37, decision: 'reject-marker', confidence: 'high' as const };
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_1', route: 'block', note: null, creditsCharged: 4, ...verdict }, plus(20))).toBe(true);
      expect(await recordAppealCheck(db, key(2), { evalId: 'eval_2', route: 'ship', note: null, creditsCharged: 4 }, plus(20))).toBe(true);
      const owned = await ownerAppeals(db, CAMPAIGN);
      expect(owned.map((row) => [row.wallet, row.reppoScore, row.reppoDecision, row.reppoConfidence])).toEqual([
        [wallet(1), 37, 'reject-marker', 'high'],
        [wallet(2), null, null, null],
      ]);
      const views = [await getAppeal(db, CAMPAIGN, wallet(1)), (await getAsk(db, CAMPAIGN, wallet(1)))?.appeal, (await board(db, CAMPAIGN, 10)).find((row) => row.wallet === wallet(1))?.appeal];
      for (const view of views) expect(Object.keys(view ?? {}).sort()).toEqual(PUBLIC_APPEAL_KEYS);
      const everything = JSON.stringify([...views, await getAsk(db, CAMPAIGN, wallet(1)), await board(db, CAMPAIGN, 10), await counts(db, CAMPAIGN)]);
      for (const hidden of ['reject-marker', '"high"', 'Score', 'Confidence']) expect(everything).not.toContain(hidden);
    });

    it("C41: a score, decision or confidence outside ReppoVerdict's bounds is refused before anything is written", async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      for (const n of [1, 2]) expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(n) });
      const base = { evalId: 'eval_1', route: 'review', note: null, creditsCharged: 4 };
      const refused: Record<string, unknown>[] = [
        ...[-1, 101, 1.5, Number.NaN, '50', true].map((score) => ({ score })),
        ...['', 'x'.repeat(65), '<b>accept</b>', 'accept\u0007', 5].map((decision) => ({ decision })),
        ...['certain', 'High', '', 0.9, 2].map((confidence) => ({ confidence })),
      ];
      for (const bad of refused) {
        await expect(recordAppealCheck(db, key(1), { ...base, ...bad } as Parameters<typeof recordAppealCheck>[2], plus(20))).rejects.toThrow(StoreError);
      }
      expect((await getAppeal(db, CAMPAIGN, wallet(1)))?.checkStatus).toBe('checking');
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ reppoEvalId: null, reppoScore: null, reppoDecision: null, reppoConfidence: null });
      // The edges themselves are kept.
      const edge = { score: 100, decision: 'x'.repeat(64), confidence: 'low' as const };
      expect(await recordAppealCheck(db, key(1), { ...base, route: 'review', ...edge }, plus(21))).toBe(true);
      expect(await recordAppealCheck(db, key(2), { ...base, evalId: 'eval_2', route: 'review', score: 0, decision: 'accept', confidence: 'medium' }, plus(21))).toBe(true);
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => [row.reppoScore, row.reppoDecision, row.reppoConfidence])).toEqual([
        [100, 'x'.repeat(64), 'low'],
        [0, 'accept', 'medium'],
      ]);
    });

    it('C41: an appeal try that was not its fault is handed back, never below zero, and its wait still holds', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      const attempts = async () => (await ownerAppeals(db, CAMPAIGN))[0]?.attempts;
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ attempts: 1 });
      for (const refundTry of ['yes', 1, null]) {
        await expect(releaseAppeal(db, key(1), plus(2), 6, 30, { refundTry } as unknown as { refundTry: boolean })).rejects.toThrow(StoreError);
      }
      expect(await releaseAppeal(db, key(1), plus(2), 6, 30, { refundTry: true })).toBe('queued');
      expect(await attempts()).toBe(0);
      expect(await takeAppeal(db, plus(31), 300, 6)).toBeNull();
      expect(await takeAppeal(db, plus(32), 300, 6)).toMatchObject({ attempts: 1 });
      // At its last attempt, a refunded try still queues the appeal rather than ending it unchecked.
      await db.query('UPDATE appeals SET attempts = 6 WHERE wallet = $1', [wallet(1)]);
      expect(await releaseAppeal(db, key(1), plus(33), 6, 0, { refundTry: true })).toBe('queued');
      expect(await attempts()).toBe(5);
      expect(await takeAppeal(db, plus(34), 300, 6)).toMatchObject({ attempts: 6 });
      await db.query('UPDATE appeals SET attempts = 0 WHERE wallet = $1', [wallet(1)]);
      expect(await releaseAppeal(db, key(1), plus(35), 6, 0, { refundTry: true })).toBe('queued');
      expect(await attempts()).toBe(0);
    });

    it('C41: an appeal out of attempts ends unchecked, never checked, and one with no record can be marked unchecked', async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2, 3]) expect(await decided(n, 'hold')).toEqual({ slot: null });
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      expect(await takeAppeal(db, plus(10), 60, 2)).toMatchObject({ wallet: wallet(1), attempts: 1 });
      expect(await releaseAppeal(db, key(1), plus(10), 2, 0)).toBe('queued');
      expect(await takeAppeal(db, plus(11), 60, 2)).toMatchObject({ wallet: wallet(1), attempts: 2 });
      expect(await releaseAppeal(db, key(1), plus(11), 2, 0)).toBe('unchecked');
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toMatchObject({ checkStatus: 'unchecked', reppoRoute: null, checkedAt: plus(11) });
      expect(await releaseAppeal(db, key(1), plus(12), 2, 0)).toBeNull();

      // A worker that dies holding its last attempt: the next take ends it unchecked and moves on.
      expect(await takeAppeal(db, plus(20), 60, 1)).toMatchObject({ wallet: wallet(2), attempts: 1 });
      expect(await takeAppeal(db, plus(80), 60, 1)).toMatchObject({ wallet: wallet(3), attempts: 1 });
      expect((await getAppeal(db, CAMPAIGN, wallet(2)))?.checkStatus).toBe('unchecked');
      expect(await markAppealUnchecked(db, key(1), plus(81))).toBe(false);
      expect(await markAppealUnchecked(db, key(3), plus(81))).toBe(true);
      expect(await getAppeal(db, CAMPAIGN, wallet(3))).toMatchObject({ checkStatus: 'unchecked', checkedAt: plus(81) });
      expect(await recordAppealCheck(db, key(3), { evalId: 'eval_9', route: 'ship', note: null, creditsCharged: 1 }, plus(82))).toBe(false);
      expect(await counts(db, CAMPAIGN)).toMatchObject({ appeals: { filed: 3, checked: 0, block: 0, reversed: 0 } });
    });

    it('C11: settleAppeal refuses an appeal that is not open, a reversal with no action or no more generous one, and a changed ask', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await decided(2, 'partial')).toEqual({ slot: 1 });
      await failed(3);
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), NOW)).toBe('queued');
      const settle = (n: number, outcome: 'reversed' | 'upheld', newAction?: 'full' | 'partial') =>
        settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(n), outcome, newAction: newAction ?? null, ownerNote: null }, plus(5));

      expect(await settle(9, 'upheld')).toEqual({ refused: 'no appeal from this wallet' });
      expect(await settle(1, 'reversed')).toEqual({ refused: 'a reversal needs a new action, full or partial' });
      expect(await settle(2, 'reversed', 'partial')).toEqual({ refused: 'the new action must be more generous than the appealed one' });
      expect(await settle(1, 'upheld', 'full')).toEqual({ refused: 'an upheld appeal takes no new action' });
      await expect(
        settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed', newAction: 'hold' as 'full', ownerNote: null }, NOW),
      ).rejects.toThrow(StoreError);
      await expect(
        settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'upheld', newAction: null, ownerNote: '<b>no</b>' }, NOW),
      ).rejects.toThrow(StoreError);

      // An appealed ask is never queued again; one requeued before that rule and then approved no longer matches.
      expect(await requeueFailedAsk(db, CAMPAIGN, wallet(3), plus(1))).toEqual({ requeued: false, cause: 'the ask has an appeal' });
      expect(await requeuedBeforeTheRule(3, plus(2))).toEqual({ slot: 2 });
      expect(await settle(3, 'reversed', 'full')).toEqual({ refused: 'the ask changed after the appeal was filed' });

      expect(await settle(1, 'upheld')).toEqual({ slot: null });
      expect(await settle(1, 'upheld')).toEqual({ refused: 'the appeal is already settled' });
      expect(await settle(1, 'reversed', 'full')).toEqual({ refused: 'the appeal is already settled' });
      expect(await askRow(1)).toMatchObject({ status: 'decided', action: 'hold', share_bps: 0, slot: null, reversed_by_appeal: false });
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toMatchObject({ outcome: 'upheld', newAction: null, settledAt: plus(5) });
    });

    it('C23: the submit mark is set once on a checking appeal with no id, survives a lease expiry and a release, and stays private', async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      expect(await markAppealSubmitting(db, key(1), plus(3))).toBe(false);
      expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 1, submitStarted: false });
      expect(await markAppealSubmitting(db, key(1), plus(11))).toBe(true);
      expect(await markAppealSubmitting(db, key(1), plus(12))).toBe(false);
      // The worker died before the evaluation id was kept: the next take after the lease says a submit was started.
      expect(await takeAppeal(db, plus(310), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 2, reppoEvalId: null, submitStarted: true });
      expect(await markAppealSubmitting(db, key(1), plus(311))).toBe(false);
      expect(await releaseAppeal(db, key(1), plus(312), 6, 0)).toBe('queued');
      expect(await takeAppeal(db, plus(313), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 3, submitStarted: true });
      const cause = 'the outside check may already have been paid for';
      for (const bad of ['', 'x'.repeat(121), '<b>paid</b>', 'two\nlines', 'tab\there']) {
        await expect(markAppealUnchecked(db, key(1), plus(314), bad)).rejects.toThrow(StoreError);
      }
      expect((await getAppeal(db, CAMPAIGN, wallet(1)))?.checkStatus).toBe('checking');
      expect(await markAppealUnchecked(db, key(1), plus(315), cause)).toBe(true);
      const owned = (await ownerAppeals(db, CAMPAIGN))[0];
      expect(owned).toMatchObject({ checkStatus: 'unchecked', checkNote: cause, submitStartedAt: plus(11), reppoEvalId: null, checkedAt: plus(315) });
      const view = await getAppeal(db, CAMPAIGN, wallet(1));
      expect(Object.keys(view ?? {}).sort()).toEqual(PUBLIC_APPEAL_KEYS);
      expect(JSON.stringify([view, await getAsk(db, CAMPAIGN, wallet(1)), await board(db, CAMPAIGN, 10)])).not.toContain(cause);
      // An appeal whose evaluation id is kept is looked up, never marked for a fresh submit.
      expect(await takeAppeal(db, plus(316), 300, 6)).toMatchObject({ wallet: wallet(2), submitStarted: false });
      expect(await noteAppealEval(db, key(2), 'eval_2', plus(317))).toBe(true);
      expect(await markAppealSubmitting(db, key(2), plus(318))).toBe(false);
      expect((await ownerAppeals(db, CAMPAIGN))[1]).toMatchObject({ submitStartedAt: null, checkNote: null });
    });

    it('C23: clearAppealSubmitting takes back the mark of a checking appeal with no id, and no other, so a later try may submit', async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2, 3]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      for (const n of [1, 2, 3]) expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(n) });
      for (const n of [1, 2]) expect(await markAppealSubmitting(db, key(n), plus(11))).toBe(true);
      expect(await noteAppealEval(db, key(2), 'eval_2', plus(12))).toBe(true);
      expect(await clearAppealSubmitting(db, key(1), plus(13))).toBe(true);
      // Refused: the mark is already gone, an evaluation exists, and wallet 3 was never marked.
      for (const n of [1, 2, 3]) expect(await clearAppealSubmitting(db, key(n), plus(13))).toBe(false);
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => row.submitStartedAt)).toEqual([null, plus(11), null]);
      expect(await markAppealSubmitting(db, key(1), plus(14))).toBe(true);
      // Refused once the appeal is no longer checking, and the mark comes back with the next take.
      expect(await releaseAppeal(db, key(1), plus(15), 6, 0)).toBe('queued');
      expect(await clearAppealSubmitting(db, key(1), plus(16))).toBe(false);
      expect(await takeAppeal(db, plus(17), 300, 6)).toMatchObject({ wallet: wallet(1), submitStarted: true });
      expect(await clearAppealSubmitting(db, { campaignId: 'not a campaign!', wallet: wallet(1) }, plus(18))).toBe(false);
      await expect(clearAppealSubmitting(db, key(1), new Date(Number.NaN))).rejects.toThrow(StoreError);
      expect((await ownerAppeals(db, CAMPAIGN))[0]?.submitStartedAt).toEqual(plus(14));
    });

    it('C11, C17: requeueFailedAsk refuses a failed ask that has an appeal, saying so, and queues one that has none', async () => {
      await createCampaign(db, terms());
      await failed(1);
      await failed(2);
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      const before = await askRow(1);
      expect(await requeueFailedAsk(db, CAMPAIGN, wallet(1), plus(1))).toEqual({ requeued: false, cause: 'the ask has an appeal' });
      expect(await askRow(1)).toEqual(before);
      expect(await requeueFailedAsk(db, CAMPAIGN, wallet(2), plus(1))).toEqual({ requeued: true });
      expect(await askRow(2)).toMatchObject({ status: 'queued', action: null, rule: null });
    });

    it('C11, C17: takeAppeal ends an appeal whose ask lost the appealed action or rule unchecked, with its cause, and never hands it out', async () => {
      await createCampaign(db, terms());
      await failed(1);
      for (const n of [2, 3]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      // Wallet 1's hold became a full approval; wallet 3 keeps its hold under another rule. Only wallet 2 still matches.
      expect(await requeuedBeforeTheRule(1, plus(5))).toEqual({ slot: 1 });
      await db.query("UPDATE asks SET rule = 'A4' WHERE campaign_id = $1 AND wallet = $2", [CAMPAIGN, wallet(3)]);
      expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(2), action: 'hold', rule: 'A9', appealedAction: 'hold', appealedRule: 'A9' });
      expect(await takeAppeal(db, plus(10_000), 300, 6)).toMatchObject({ wallet: wallet(2), attempts: 2 });
      expect(await takeAppeal(db, plus(10_000), 300, 6)).toBeNull();
      const owned = await ownerAppeals(db, CAMPAIGN);
      expect(owned.map((row) => [row.wallet, row.checkStatus, row.checkNote, row.attempts])).toEqual([
        [wallet(1), 'unchecked', 'the decision changed after the appeal', 0],
        [wallet(2), 'checking', null, 2],
        [wallet(3), 'unchecked', 'the decision changed after the appeal', 0],
      ]);
      expect(await getAppeal(db, CAMPAIGN, wallet(1))).toMatchObject({ checkStatus: 'unchecked', checkedAt: plus(10), reppoRoute: null });
      expect(await counts(db, CAMPAIGN)).toMatchObject({ appeals: { filed: 3, checked: 0, block: 0, reversed: 0 } });
    });

    it('C24: one campaign takes at most 10 appeals a day, another campaign still queues, and the 21st of the day is busy', async () => {
      expect(APPEALS_PER_CAMPAIGN_DAY).toBe(10);
      for (const id of [CAMPAIGN, 'other', 'third']) await createCampaign(db, terms({ id }));
      for (let n = 1; n <= 11; n += 1) expect(await decided(n, 'hold')).toEqual({ slot: null });
      for (let n = 1; n <= 10; n += 1) expect(await decided(n, 'hold', { campaignId: 'other' })).toEqual({ slot: null });
      expect(await decided(1, 'hold', { campaignId: 'third' })).toEqual({ slot: null });
      const answers: string[] = [];
      for (let n = 1; n <= 11; n += 1) answers.push(await addAppeal(db, appeal(n), NOW));
      for (let n = 1; n <= 10; n += 1) answers.push(await addAppeal(db, appeal(n, { campaignId: 'other' }), NOW));
      answers.push(await addAppeal(db, appeal(1, { campaignId: 'third' }), NOW));
      expect(answers).toEqual([...Array(10).fill('queued'), 'busy', ...Array(10).fill('queued'), 'busy']);
      const counted = async (name: string) => (await db.query<{ count: number }>('SELECT count FROM day_counts WHERE name = $1', [name]))[0]?.count ?? 0;
      expect([await dayCount(), await counted(campaignAppealsCounter(CAMPAIGN)), await counted(campaignAppealsCounter('other'))]).toEqual([20, 10, 10]);
      // The appeal the global ceiling refused leaves its campaign's share as it was: both counts are one transaction.
      expect(await counted(campaignAppealsCounter('third'))).toBe(0);
      expect(campaignAppealsCounter('x'.repeat(128))).toHaveLength(40);
      expect(campaignAppealsCounter('demo')).not.toBe(campaignAppealsCounter('Demo'));
      expect(await addAppeal(db, appeal(11), new Date('2026-11-12T00:00:00.000Z'))).toBe('queued');
    });

    it('C11, C17: settleRefusal answers every refusal and slot exactly as settleAppeal then does, and writes nothing', async () => {
      await createCampaign(db, terms({ maxSlots: 3 }));
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await decided(2, 'partial')).toEqual({ slot: 1 });
      expect(await decided(4, 'exclude')).toEqual({ slot: null });
      expect(await decided(5, 'hold')).toEqual({ slot: null });
      await failed(3);
      for (const n of [1, 2, 3, 4, 5]) expect(await addAppeal(db, appeal(n), NOW)).toBe('queued');
      expect(await requeuedBeforeTheRule(3, plus(1))).toEqual({ slot: 2 });
      const cases: [number, 'reversed' | 'upheld', 'full' | 'partial' | null][] = [
        [9, 'upheld', null],
        [1, 'reversed', null],
        [2, 'reversed', 'partial'],
        [1, 'upheld', 'full'],
        [3, 'reversed', 'full'],
        [2, 'reversed', 'full'],
        [1, 'reversed', 'partial'],
        [4, 'reversed', 'full'],
        [5, 'upheld', null],
        [1, 'upheld', null],
        [4, 'upheld', null],
      ];
      const tables = async () => JSON.stringify([await db.query('SELECT * FROM asks ORDER BY wallet'), await db.query('SELECT * FROM appeals ORDER BY wallet')]);
      const seen: string[] = [];
      for (const [n, outcome, newAction] of cases) {
        const before = await tables();
        const preview = await settleRefusal(db, { campaignId: CAMPAIGN, wallet: wallet(n), outcome, newAction });
        expect(await tables()).toBe(before);
        const settled = await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(n), outcome, newAction, ownerNote: null }, plus(5));
        expect(preview).toEqual('refused' in settled ? { refused: settled.refused, slot: null } : { refused: null, slot: settled.slot });
        seen.push('refused' in settled ? settled.refused : `slot ${settled.slot}`);
      }
      expect(seen).toEqual([
        'no appeal from this wallet',
        'a reversal needs a new action, full or partial',
        'the new action must be more generous than the appealed one',
        'an upheld appeal takes no new action',
        'the ask changed after the appeal was filed',
        'slot 1',
        'slot 3',
        'slot null',
        'slot null',
        'the appeal is already settled',
        'the appeal is already settled',
      ]);
      await expect(settleRefusal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'maybe' as 'upheld', newAction: null })).rejects.toThrow(StoreError);
      await expect(settleRefusal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed', newAction: 'hold' as 'full' })).rejects.toThrow(StoreError);
      expect(await settleRefusal(db, { campaignId: 'not a campaign!', wallet: wallet(1), outcome: 'upheld', newAction: null })).toEqual({ refused: 'no appeal from this wallet', slot: null });
    });

    it("S1: the owner's reversal of an appeal whose check holds an evaluation id is still checked, and its verdict is kept", async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1), submitStarted: false });
      expect(await markAppealSubmitting(db, key(1), plus(2))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(3))).toBe(true);
      expect(await releaseAppeal(db, key(1), plus(4), 6, 0)).toBe('queued');
      const reversal = { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed' as const, newAction: 'full' as const, ownerNote: null };
      expect(await settleAppeal(db, reversal, plus(5))).toEqual({ slot: 1 });
      // The worker gets what was appealed, as before: the appealed action and rule, the stored reason and record.
      expect(await takeAppeal(db, plus(6), 300, 6)).toMatchObject({
        wallet: wallet(1),
        reppoEvalId: 'eval_1',
        submitStarted: true,
        appealedAction: 'hold',
        appealedRule: 'A9',
        reason: 'Decided hold on the funder trail.',
        record: RECORD,
      });
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_1', route: 'block', note: null, creditsCharged: 4 }, plus(7))).toBe(true);
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({
        checkStatus: 'checked',
        reppoEvalId: 'eval_1',
        reppoRoute: 'block',
        checkNote: null,
        outcome: 'reversed',
        newAction: 'full',
      });
    });

    it("S1: an appeal the owner reversed before any submit is still handed out for its check", async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      const reversal = { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed' as const, newAction: 'partial' as const, ownerNote: null };
      expect(await settleAppeal(db, reversal, plus(1))).toEqual({ slot: 1 });
      expect(await takeAppeal(db, plus(2), 300, 6)).toMatchObject({
        wallet: wallet(1),
        reppoEvalId: null,
        submitStarted: false,
        appealedAction: 'hold',
        appealedRule: 'A9',
        record: RECORD,
      });
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'checking', checkNote: null });
    });

    it('S1: an open appeal with no evaluation id whose ask was changed by a direct row update still ends with the old cause', async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2, 3]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2, 3]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      await db.query("UPDATE asks SET action = 'exclude' WHERE campaign_id = $1 AND wallet = $2", [CAMPAIGN, wallet(1)]);
      await db.query("UPDATE asks SET rule = 'A4' WHERE campaign_id = $1 AND wallet = $2", [CAMPAIGN, wallet(2)]);
      expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(3) });
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => [row.wallet, row.checkStatus, row.checkNote])).toEqual([
        [wallet(1), 'unchecked', APPEAL_DECISION_CHANGED],
        [wallet(2), 'unchecked', APPEAL_DECISION_CHANGED],
        [wallet(3), 'checking', null],
      ]);
      expect(APPEAL_DECISION_CHANGED).toBe('the decision changed after the appeal');
    });

    it('S2: sameDecision compares action and rule, and both takeAppeal and the settlement refuse a rule-only change by it', async () => {
      const pairs: [{ action: string; rule: string }, { action: string; rule: string }, boolean][] = [
        [{ action: 'hold', rule: 'A9' }, { action: 'hold', rule: 'A9' }, true],
        [{ action: 'exclude', rule: 'A3' }, { action: 'exclude', rule: 'A3' }, true],
        [{ action: 'hold', rule: 'A9' }, { action: 'hold', rule: 'A4' }, false],
        [{ action: 'hold', rule: 'A9' }, { action: 'full', rule: 'A9' }, false],
        [{ action: 'partial', rule: 'A5' }, { action: 'exclude', rule: 'A3' }, false],
        [{ action: 'hold', rule: 'A1' }, { action: 'hold', rule: 'a1' }, false],
        [{ action: 'hold', rule: 'A1' }, { action: 'Hold', rule: 'A1' }, false],
      ];
      for (const [appealed, ask, same] of pairs) expect({ appealed, ask, same: sameDecision(appealed, ask) }).toEqual({ appealed, ask, same });
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      for (const n of [1, 2]) await db.query("UPDATE asks SET rule = 'A4' WHERE campaign_id = $1 AND wallet = $2", [CAMPAIGN, wallet(n)]);
      const reversal = { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed' as const, newAction: 'full' as const };
      expect(await settleRefusal(db, reversal)).toEqual({ refused: 'the ask changed after the appeal was filed', slot: null });
      expect(await settleAppeal(db, { ...reversal, ownerNote: null }, plus(3))).toEqual({ refused: 'the ask changed after the appeal was filed' });
      expect(await askRow(1)).toMatchObject({ action: 'hold', rule: 'A4', slot: null, reversed_by_appeal: false });
      expect(await takeAppeal(db, plus(4), 300, 6)).toBeNull();
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => row.checkNote)).toEqual([APPEAL_DECISION_CHANGED, APPEAL_DECISION_CHANGED]);
    });

    it("S3: the outside judge's note and decision and a check's cause are one line, refused like a note that is not plain text", async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1) });
      const check = { evalId: 'eval_1', route: 'review' as const, note: null, creditsCharged: 4 };
      await expect(recordAppealCheck(db, key(1), { ...check, note: '<b>fine</b>' }, plus(2))).rejects.toThrow(StoreError);
      for (const broken of ['one\u2028two', 'one\u2029two', 'one\ntwo', 'one\u0085two']) {
        await expect(recordAppealCheck(db, key(1), { ...check, note: broken }, plus(2))).rejects.toThrow(StoreError);
        await expect(recordAppealCheck(db, key(1), { ...check, decision: broken }, plus(2))).rejects.toThrow(StoreError);
        await expect(markAppealUnchecked(db, key(1), plus(2), broken)).rejects.toThrow(StoreError);
      }
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'checking', reppoNote: null, reppoDecision: null, checkNote: null });
      expect(await recordAppealCheck(db, key(1), { ...check, note: 'One line from the judges.', decision: 'accept' }, plus(3))).toBe(true);
    });

    it('S4: a paid check is followed past its attempts for a day from its submit, then ends unchecked with the exact cause', async () => {
      expect([APPEAL_LOOKUP_MAX_SECONDS, APPEAL_LOOKUP_EXPIRED]).toEqual([86_400, 'the outside check did not finish in a day']);
      const day = APPEAL_LOOKUP_MAX_SECONDS;
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1) });
      expect(await markAppealSubmitting(db, key(1), plus(2))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(3))).toBe(true);
      expect(await releaseAppeal(db, key(1), plus(3), 6, 0)).toBe('queued');
      await db.query('UPDATE appeals SET attempts = 7 WHERE wallet = $1', [wallet(1)]);
      // Past maxAttempts of 6 and inside the day: still taken, and a release queues it again rather than ending it.
      expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 8, reppoEvalId: 'eval_1' });
      expect(await releaseAppeal(db, key(1), plus(11), 6, 0)).toBe('queued');
      // Exactly a day after the submit mark it is still followed; a second later takeAppeal ends it.
      expect(await takeAppeal(db, plus(2 + day), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 9 });
      expect(await releaseAppeal(db, key(1), plus(2 + day), 6, 0)).toBe('queued');
      expect(await takeAppeal(db, plus(3 + day), 300, 6)).toBeNull();
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'unchecked', checkNote: APPEAL_LOOKUP_EXPIRED, attempts: 9, checkedAt: plus(3 + day) });
      // A release a day after the submit ends it the same way.
      expect(await addAppeal(db, appeal(2), plus(4 + day))).toBe('queued');
      expect(await takeAppeal(db, plus(5 + day), 300, 6)).toMatchObject({ wallet: wallet(2) });
      expect(await markAppealSubmitting(db, key(2), plus(5 + day))).toBe(true);
      expect(await noteAppealEval(db, key(2), 'eval_2', plus(6 + day))).toBe(true);
      expect(await releaseAppeal(db, key(2), plus(6 + 2 * day), 6, 0)).toBe('unchecked');
      expect((await ownerAppeals(db, CAMPAIGN))[1]).toMatchObject({ checkStatus: 'unchecked', checkNote: APPEAL_LOOKUP_EXPIRED });
    });

    it("S5: appealStanding answers each of its five values, equal to addAppeal's own refusal on the same rows, and writes nothing", async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold')).toEqual({ slot: null });
      expect(await decided(2, 'full')).toEqual({ slot: 1 });
      await failed(4);
      expect(await decided(5, 'hold')).toEqual({ slot: null });
      expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: wallet(3), signedAt: 1_800_000_000, signature: SIGNATURE }, NOW)).toBe('queued');
      expect(await addAppeal(db, appeal(5), NOW)).toBe('queued');
      const snapshot = async () => JSON.stringify([await db.query('SELECT * FROM appeals ORDER BY wallet'), await db.query('SELECT * FROM day_counts ORDER BY name')]);
      const before = await snapshot();
      const standings: [number, string, string][] = [
        [1, CAMPAIGN, 'open'],
        [4, CAMPAIGN, 'open'],
        [5, CAMPAIGN, 'exists'],
        [9, CAMPAIGN, 'unknown'],
        [1, 'missing', 'unknown'],
        [1, 'not a campaign!', 'unknown'],
        [3, CAMPAIGN, 'undecided'],
        [2, CAMPAIGN, 'approved'],
      ];
      for (const [n, campaignId, standing] of standings) expect({ n, campaignId, standing: await appealStanding(db, campaignId, wallet(n)) }).toEqual({ n, campaignId, standing });
      expect(await appealStanding(db, CAMPAIGN, wallet(1).toLowerCase())).toBe('open');
      await expect(appealStanding(db, CAMPAIGN, 'not an address')).rejects.toThrow();
      expect(await snapshot()).toBe(before);
      // Every refusal is addAppeal's own answer on the same rows, and an open wallet is one addAppeal queues.
      for (const [n, campaignId, standing] of standings) {
        const filed = await addAppeal(db, appeal(n, { campaignId }), NOW);
        expect({ n, campaignId, filed }).toEqual({ n, campaignId, filed: standing === 'open' ? 'queued' : standing });
      }
    });

    it('C56: countUnclearSubmit counts a marked submit with no id once, clears the mark, counts again after a new mark, and is never reset', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1), unclearSubmits: 0 });
      expect(await markAppealSubmitting(db, key(1), plus(2))).toBe(true);
      expect(await countUnclearSubmit(db, key(1), plus(3))).toEqual({ counted: true, unclearSubmits: 1 });
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'checking', submitStartedAt: null, unclearSubmits: 1 });
      expect(await countUnclearSubmit(db, key(1), plus(4))).toEqual({ counted: false, unclearSubmits: 1 });
      expect(await markAppealSubmitting(db, key(1), plus(5))).toBe(true);
      expect(await countUnclearSubmit(db, key(1), plus(6))).toEqual({ counted: true, unclearSubmits: 2 });
      // An evaluation id kept and a check recorded later leave the count as history.
      expect(await markAppealSubmitting(db, key(1), plus(7))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(8))).toBe(true);
      expect(await recordAppealCheck(db, key(1), { evalId: 'eval_1', route: 'ship', note: null, creditsCharged: 4 }, plus(9))).toBe(true);
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ checkStatus: 'checked', submitStartedAt: plus(7), unclearSubmits: 2 });
      await expect(countUnclearSubmit(db, key(9), plus(10))).rejects.toThrow(StoreError);
      await expect(countUnclearSubmit(db, { campaignId: 'not a campaign!', wallet: wallet(1) }, plus(10))).rejects.toThrow(StoreError);
      await expect(countUnclearSubmit(db, key(1), new Date(Number.NaN))).rejects.toThrow(StoreError);
    });

    it('C56: countUnclearSubmit changes nothing on a row that keeps an evaluation id or has no submit mark', async () => {
      await createCampaign(db, terms());
      for (const n of [1, 2]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      for (const n of [1, 2]) expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(n) });
      expect(await markAppealSubmitting(db, key(1), plus(11))).toBe(true);
      expect(await noteAppealEval(db, key(1), 'eval_1', plus(12))).toBe(true);
      const rows = async () => JSON.stringify(await db.query('SELECT * FROM appeals ORDER BY wallet'));
      const before = await rows();
      for (const n of [1, 2]) expect(await countUnclearSubmit(db, key(n), plus(13))).toEqual({ counted: false, unclearSubmits: 0 });
      expect(await rows()).toBe(before);
    });

    it('C56: ten calls at once on one marked row count it exactly once, and every one reads the count after it', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1) });
      expect(await markAppealSubmitting(db, key(1), plus(2))).toBe(true);
      const results = await Promise.all(Array.from({ length: 10 }, () => countUnclearSubmit(db, key(1), plus(3))));
      expect(results.filter((result) => result.counted)).toHaveLength(1);
      expect(results.map((result) => result.unclearSubmits)).toEqual(Array(10).fill(1));
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ unclearSubmits: 1, submitStartedAt: null });
    });

    it('C56: takeAppeal and the owner listing carry the unclear submit count, and no public view does', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(await takeAppeal(db, plus(1), 300, 6)).toMatchObject({ wallet: wallet(1) });
      expect(await markAppealSubmitting(db, key(1), plus(2))).toBe(true);
      expect(await countUnclearSubmit(db, key(1), plus(3))).toEqual({ counted: true, unclearSubmits: 1 });
      expect(await releaseAppeal(db, key(1), plus(4), 6, 0)).toBe('queued');
      expect(await takeAppeal(db, plus(5), 300, 6)).toMatchObject({ wallet: wallet(1), attempts: 2, submitStarted: false, unclearSubmits: 1 });
      expect((await ownerAppeals(db, CAMPAIGN))[0]?.unclearSubmits).toBe(1);
      const views = [await getAppeal(db, CAMPAIGN, wallet(1)), (await getAsk(db, CAMPAIGN, wallet(1)))?.appeal, (await board(db, CAMPAIGN, 10))[0]?.appeal];
      for (const view of views) expect(Object.keys(view ?? {}).sort()).toEqual(PUBLIC_APPEAL_KEYS);
      expect(JSON.stringify([views, await counts(db, CAMPAIGN)]).toLowerCase()).not.toContain('unclear');
    });

    it('C56: an appeal with no evaluation id ended at maxAttempts keeps APPEAL_MAYBE_PAID when marked or counted, and no cause otherwise', async () => {
      expect(APPEAL_MAYBE_PAID).toBe('the outside check may already have been paid for');
      await createCampaign(db, terms());
      for (const n of [1, 2, 3, 4, 5]) expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
      for (const n of [1, 2, 3, 4, 5]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
      // Wallet 1: marked, ended by a release at maxAttempts.
      expect(await takeAppeal(db, plus(10), 300, 6)).toMatchObject({ wallet: wallet(1) });
      expect(await markAppealSubmitting(db, key(1), plus(10))).toBe(true);
      expect(await releaseAppeal(db, key(1), plus(11), 1, 0)).toBe('unchecked');
      // Wallet 2: counted, so no longer marked, then ended by takeAppeal at maxAttempts, which hands out wallet 3 instead.
      expect(await takeAppeal(db, plus(12), 300, 6)).toMatchObject({ wallet: wallet(2) });
      expect(await markAppealSubmitting(db, key(2), plus(12))).toBe(true);
      expect(await countUnclearSubmit(db, key(2), plus(12))).toEqual({ counted: true, unclearSubmits: 1 });
      expect(await releaseAppeal(db, key(2), plus(13), 6, 0)).toBe('queued');
      expect(await takeAppeal(db, plus(14), 300, 1)).toMatchObject({ wallet: wallet(3) });
      // Wallet 3: neither, ended by a release at maxAttempts.
      expect(await releaseAppeal(db, key(3), plus(15), 1, 0)).toBe('unchecked');
      // Wallet 4 marked and wallet 5 neither, both ended by takeAppeal once their leases ran out.
      expect(await takeAppeal(db, plus(16), 300, 6)).toMatchObject({ wallet: wallet(4) });
      expect(await markAppealSubmitting(db, key(4), plus(16))).toBe(true);
      expect(await takeAppeal(db, plus(17), 300, 6)).toMatchObject({ wallet: wallet(5) });
      expect(await takeAppeal(db, plus(400), 300, 1)).toBeNull();
      expect((await ownerAppeals(db, CAMPAIGN)).map((row) => [row.wallet, row.checkStatus, row.checkNote])).toEqual([
        [wallet(1), 'unchecked', APPEAL_MAYBE_PAID],
        [wallet(2), 'unchecked', APPEAL_MAYBE_PAID],
        [wallet(3), 'unchecked', null],
        [wallet(4), 'unchecked', APPEAL_MAYBE_PAID],
        [wallet(5), 'unchecked', null],
      ]);
    });

    it('C11, C44, C27: a reversal approves the ask, takes the next slot while one is left, and slotHolders lists it once', async () => {
      await createCampaign(db, terms({ maxSlots: 2 }));
      expect(await decided(1, 'full')).toEqual({ slot: 1 });
      expect(await decided(2, 'hold')).toEqual({ slot: null });
      expect(await decided(3, 'exclude')).toEqual({ slot: null });
      await failed(4);
      for (const n of [2, 3, 4]) expect(await addAppeal(db, appeal(n), NOW)).toBe('queued');
      const settle = (n: number, newAction: 'full' | 'partial') =>
        settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(n), outcome: 'reversed', newAction, ownerNote: OWNER_NOTE }, plus(10));

      expect(await settle(2, 'partial')).toEqual({ slot: 2 });
      expect(await askRow(2)).toMatchObject({ status: 'decided', action: 'partial', share_bps: 5000, rule: 'A9', slot: 2, reversed_by_appeal: true });
      expect(await slotHolders(db, CAMPAIGN)).toEqual([
        { wallet: wallet(1), action: 'full', shareBps: 10_000, slot: 1 },
        { wallet: wallet(2), action: 'partial', shareBps: 5_000, slot: 2 },
      ]);

      // No slot left: the reversal stands as an approval, with no slot and nothing to pay.
      expect(await settle(3, 'full')).toEqual({ slot: null });
      expect(await askRow(3)).toMatchObject({ action: 'full', share_bps: 10_000, rule: 'A3', slot: null, reversed_by_appeal: true });
      // A failed ask reversed becomes decided, by the owner, with no facts read.
      expect(await settle(4, 'full')).toEqual({ slot: null });
      expect(await askRow(4)).toMatchObject({ status: 'decided', action: 'full', rule: 'A1', slot: null, reversed_by_appeal: true });
      expect((await slotHolders(db, CAMPAIGN)).map((holder) => holder.wallet)).toEqual([wallet(1), wallet(2)]);
      expect(await getAsk(db, CAMPAIGN, wallet(2))).toMatchObject({
        action: 'partial',
        shareBps: 5000,
        slot: 2,
        appeal: { outcome: 'reversed', newAction: 'partial', settledAt: plus(10) },
      });
      expect(await counts(db, CAMPAIGN)).toMatchObject({ slotsTaken: 2, slotsLeft: 0, appeals: { filed: 3, checked: 0, block: 0, reversed: 3 } });
    });

    it('C44: a partial raised to full keeps its slot, and a reversal on a free campaign takes the next number', async () => {
      await createCampaign(db, terms({ maxSlots: 3 }));
      expect(await decided(1, 'partial')).toEqual({ slot: 1 });
      expect(await decided(2, 'full')).toEqual({ slot: 2 });
      expect(await decided(3, 'hold')).toEqual({ slot: null });
      for (const n of [1, 3]) expect(await addAppeal(db, appeal(n), NOW)).toBe('queued');
      expect(
        await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed', newAction: 'full', ownerNote: null }, plus(1)),
      ).toEqual({ slot: 1 });
      expect(
        await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(3), outcome: 'reversed', newAction: 'full', ownerNote: null }, plus(2)),
      ).toEqual({ slot: 3 });
      expect(await slotHolders(db, CAMPAIGN)).toEqual([
        { wallet: wallet(1), action: 'full', shareBps: 10_000, slot: 1 },
        { wallet: wallet(2), action: 'full', shareBps: 10_000, slot: 2 },
        { wallet: wallet(3), action: 'full', shareBps: 10_000, slot: 3 },
      ]);
      expect(await askRow(1)).toMatchObject({ action: 'full', share_bps: 10_000, slot: 1, reversed_by_appeal: true });
    });

    describe('the appeal review', () => {
      const REVIEW: AppealReviewRecord = {
        advice: 'reverse',
        reason: 'A second look at the same facts would give a partial reward.',
        kind: 'judged',
        secondAction: 'partial',
        reasonBacked: false,
        gap: 'The reason names a sweep the record does not show.',
        requestId: 'run-review-1',
      };
      const WAIT = 600;
      const publicViews = async (n: number) => [
        await getAppeal(db, CAMPAIGN, wallet(n)),
        (await getAsk(db, CAMPAIGN, wallet(n)))?.appeal,
        (await board(db, CAMPAIGN, 10)).find((row) => row.wallet === wallet(n))?.appeal,
      ];
      const owned = async (n: number) => (await ownerAppeals(db, CAMPAIGN)).find((row) => row.wallet === wallet(n));

      it('C66: hands an open appeal out with the decision and what the ask kept, counts the call, waits before a second, and never makes a third', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        const first = await takeAppealReview(db, plus(1), WAIT);
        expect(first).toEqual({
          campaignId: CAMPAIGN,
          wallet: wallet(1),
          tries: 1,
          action: 'hold',
          rule: 'A9',
          reason: 'Decided hold on the funder trail.',
          record: RECORD,
          funder: null,
        });
        expect(await takeAppealReview(db, plus(WAIT), WAIT)).toBeNull();
        expect(await takeAppealReview(db, plus(WAIT + 1), WAIT)).toMatchObject({ wallet: wallet(1), tries: 2 });
        // The second call is still out: until its own wait has passed, nothing is handed out and nothing is ended.
        expect(await takeAppealReview(db, plus(2 * WAIT), WAIT)).toBeNull();
        expect(await owned(1)).toMatchObject({ reviewTries: APPEAL_REVIEW_MAX_TRIES, review: null, reviewNote: null });
        // It never reported back, so the next take after its wait ends the review with fixed words and still makes no third call.
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
        expect(await owned(1)).toMatchObject({ reviewTries: APPEAL_REVIEW_MAX_TRIES, review: null, reviewNote: APPEAL_REVIEW_NO_ANSWER });
        expect(await recordAppealReview(db, { campaignId: CAMPAIGN, wallet: wallet(1) }, REVIEW, plus(100_001))).toBe(false);
        await expect(db.query('UPDATE appeals SET review_tries = 3 WHERE wallet = $1', [wallet(1)])).rejects.toThrow(StoreError);
      });

      it('C59: what is handed out holds the funder the ask kept and nothing of the appeal itself', async () => {
        await createCampaign(db, terms());
        const funder = { address: wallet(77), kind: 'exchange', fanout: 3, hops: 0 };
        expect(await decided(1, 'hold', { record: RECORD, facts: { funder } })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        const taken = await takeAppealReview(db, plus(1), WAIT);
        expect(taken?.funder).toEqual({ address: wallet(77), hops: 0 });
        const handed = JSON.stringify(taken);
        for (const hidden of [TEXT, appealTextHash(TEXT), APPEAL_SIGNATURE.slice(2), SIGNATURE.slice(2)]) expect(handed).not.toContain(hidden);
      });

      it('keeps the first advice written, shows it in every public view, and leaves the ask, the outside check and the count of calls alone', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        const askBefore = await askRow(1);
        expect(await recordAppealReview(db, key(1), REVIEW, plus(1))).toBe(false);
        expect(await takeAppealReview(db, plus(1), WAIT)).toMatchObject({ tries: 1 });
        expect(await recordAppealReview(db, key(1), REVIEW, plus(2))).toBe(true);
        expect(await recordAppealReview(db, key(1), { ...REVIEW, advice: 'uphold' }, plus(3))).toBe(false);
        const { requestId, ...shown } = REVIEW;
        for (const view of await publicViews(1)) expect(view?.review).toEqual({ ...shown, reviewedAt: plus(2) });
        expect(JSON.stringify(await publicViews(1))).not.toContain(requestId);
        expect(await owned(1)).toMatchObject({ reviewTries: 1, reviewRequestId: requestId, reviewNote: null, checkStatus: 'queued', outcome: 'open' });
        expect(await askRow(1)).toEqual(askBefore);
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
        expect(await takeAppeal(db, plus(4), 60, 3)).toMatchObject({ wallet: wallet(1) });
      });

      it('C17: advice binds no settlement, whichever way it points', async () => {
        await createCampaign(db, terms());
        for (const n of [1, 2]) {
          expect(await decided(n, 'hold', { record: RECORD })).toEqual({ slot: null });
          expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
          expect(await takeAppealReview(db, plus(10), WAIT)).toMatchObject({ wallet: wallet(n) });
        }
        expect(await recordAppealReview(db, key(1), { ...REVIEW, advice: 'uphold', secondAction: 'hold' }, plus(11))).toBe(true);
        expect(await recordAppealReview(db, key(2), REVIEW, plus(11))).toBe(true);
        expect(await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed', newAction: 'full', ownerNote: null }, plus(12))).toEqual({ slot: 1 });
        expect(await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(2), outcome: 'upheld', newAction: null, ownerNote: null }, plus(12))).toEqual({ slot: null });
        expect((await getAppeal(db, CAMPAIGN, wallet(1)))?.review?.advice).toBe('uphold');
        expect((await getAppeal(db, CAMPAIGN, wallet(2)))?.review?.advice).toBe('reverse');
      });

      it('ends, with a fixed cause and no call counted, a review that can never be made, and hands out the next one that can', async () => {
        await createCampaign(db, terms());
        await failed(1);
        expect(await decided(2, 'hold')).toEqual({ slot: null });
        expect(await decided(3, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await decided(4, 'hold', { record: RECORD })).toEqual({ slot: null });
        for (const n of [1, 2, 3, 4]) expect(await addAppeal(db, appeal(n), plus(n))).toBe('queued');
        await db.query("UPDATE asks SET rule = 'A4' WHERE campaign_id = $1 AND wallet = $2", [CAMPAIGN, wallet(3)]);
        expect(await takeAppealReview(db, plus(10), WAIT)).toMatchObject({ wallet: wallet(4), tries: 1 });
        expect((await ownerAppeals(db, CAMPAIGN)).map((row) => [row.reviewTries, row.reviewNote])).toEqual([
          [0, APPEAL_REVIEW_NO_RECORD],
          [0, APPEAL_REVIEW_NO_RECORD],
          [0, APPEAL_DECISION_CHANGED],
          [1, null],
        ]);
        for (const n of [1, 2, 3]) {
          for (const view of await publicViews(n)) expect(view?.review).toBeNull();
          expect(await recordAppealReview(db, key(n), REVIEW, plus(11))).toBe(false);
        }
      });

      it('hands out an appeal the owner upheld, and keeps its review beside the settlement', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        expect(await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'upheld', newAction: null, ownerNote: null }, plus(1))).toEqual({ slot: null });
        expect(await takeAppealReview(db, plus(2), WAIT)).toMatchObject({ wallet: wallet(1), tries: 1, action: 'hold' });
        expect(await recordAppealReview(db, key(1), REVIEW, plus(3))).toBe(true);
        expect(await owned(1)).toMatchObject({ outcome: 'upheld', reviewTries: 1, review: { advice: REVIEW.advice } });
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
      });

      it('never hands out a reversed appeal', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        const settled = await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed', newAction: 'full', ownerNote: null }, plus(1));
        expect('refused' in settled).toBe(false);
        expect(await takeAppealReview(db, plus(2), WAIT)).toBeNull();
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
        expect(await owned(1)).toMatchObject({ outcome: 'reversed', reviewTries: 0, review: null, reviewNote: null });
      });

      it('C66: drops a review whose appeal the owner reversed while the call was out, and buys no other call for it', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        expect(await takeAppealReview(db, plus(1), WAIT)).toMatchObject({ wallet: wallet(1), tries: 1 });
        const reversal = { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'reversed' as const, newAction: 'full' as const, ownerNote: null };
        expect(await settleAppeal(db, reversal, plus(2))).toEqual({ slot: 1 });
        expect(await recordAppealReview(db, key(1), REVIEW, plus(3))).toBe(false);
        for (const view of await publicViews(1)) expect(view).toMatchObject({ outcome: 'reversed', review: null });
        expect(await owned(1)).toMatchObject({ outcome: 'reversed', reviewTries: 1, review: null, reviewRequestId: null });
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
        expect((await owned(1))?.reviewTries).toBe(1);
      });

      it('C66: keeps a review whose appeal the owner upheld while the call was out', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        expect(await takeAppealReview(db, plus(1), WAIT)).toMatchObject({ wallet: wallet(1), tries: 1 });
        expect(await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'upheld', newAction: null, ownerNote: null }, plus(2))).toEqual({ slot: null });
        expect(await recordAppealReview(db, key(1), REVIEW, plus(3))).toBe(true);
        const review = { advice: REVIEW.advice, reason: REVIEW.reason, kind: REVIEW.kind, reviewedAt: plus(3) };
        for (const view of await publicViews(1)) expect(view).toMatchObject({ outcome: 'upheld', settledAt: plus(2), review });
      });

      it('endAppealReview ends a review with no advice, once, and nothing is written or handed out after it', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        expect(await takeAppealReview(db, plus(1), WAIT)).toMatchObject({ tries: 1 });
        expect(await endAppealReview(db, key(1), plus(2), 'the review gave no usable answer')).toBe(true);
        expect(await endAppealReview(db, key(1), plus(3), 'another cause')).toBe(false);
        expect(await recordAppealReview(db, key(1), REVIEW, plus(3))).toBe(false);
        expect(await takeAppealReview(db, plus(100_000), WAIT)).toBeNull();
        expect(await owned(1)).toMatchObject({ reviewTries: 1, review: null, reviewNote: 'the review gave no usable answer' });
        for (const view of await publicViews(1)) expect(view?.review).toBeNull();
        expect(await endAppealReview(db, key(9), plus(3), 'no such appeal')).toBe(false);
      });

      it('C13, C34: refuses a review whose words or texts are not what core allows, before anything is written', async () => {
        await createCampaign(db, terms());
        expect(await decided(1, 'hold', { record: RECORD })).toEqual({ slot: null });
        expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
        expect(await takeAppealReview(db, plus(1), WAIT)).toMatchObject({ tries: 1 });
        const bad: Partial<Record<keyof AppealReviewRecord, unknown>>[] = [
          { advice: 'approve' },
          { kind: 'guessed' },
          { secondAction: 'bonus' },
          { reasonBacked: 'yes' },
          { reason: '' },
          { reason: 'x'.repeat(281) },
          { reason: 'See https://example.com for more.' },
          { reason: 'Line one.\nLine two.' },
          { gap: 'Line one.\nLine two.' },
          { gap: 'x'.repeat(281) },
          { requestId: 'run 1' },
          { requestId: 'x'.repeat(129) },
        ];
        for (const change of bad) {
          await expect(recordAppealReview(db, key(1), { ...REVIEW, ...change } as AppealReviewRecord, plus(2))).rejects.toThrow(StoreError);
        }
        await expect(endAppealReview(db, key(1), plus(2), 'Line one.\nLine two.')).rejects.toThrow(StoreError);
        await expect(endAppealReview(db, key(1), plus(2), 'x'.repeat(121))).rejects.toThrow(StoreError);
        await expect(takeAppealReview(db, plus(2), 0)).rejects.toThrow(StoreError);
        expect(await owned(1)).toMatchObject({ review: null, reviewNote: null });
        expect(await recordAppealReview(db, key(1), { ...REVIEW, gap: null, requestId: null, secondAction: null, reasonBacked: null }, plus(3))).toBe(true);
      });
    });

    it('C34, C40: the public views hold only the public appeal fields, never the text, hash, signature, note or record', async () => {
      await createCampaign(db, terms());
      expect(await decided(1, 'hold', { record: { ...RECORD, secretMarker: 'record-only-marker' } })).toEqual({ slot: null });
      expect(await decided(2, 'hold')).toEqual({ slot: null });
      expect(await addAppeal(db, appeal(1), NOW)).toBe('queued');
      expect(
        await settleAppeal(db, { campaignId: CAMPAIGN, wallet: wallet(1), outcome: 'upheld', newAction: null, ownerNote: OWNER_NOTE }, plus(1)),
      ).toEqual({ slot: null });
      const views = [await getAppeal(db, CAMPAIGN, wallet(1)), (await getAsk(db, CAMPAIGN, wallet(1)))?.appeal, (await board(db, CAMPAIGN, 10)).find((row) => row.wallet === wallet(1))?.appeal];
      for (const view of views) expect(Object.keys(view ?? {}).sort()).toEqual(PUBLIC_APPEAL_KEYS);
      expect((await getAsk(db, CAMPAIGN, wallet(2)))?.appeal).toBeNull();
      expect((await board(db, CAMPAIGN, 10)).find((row) => row.wallet === wallet(2))?.appeal).toBeNull();
      const everything = JSON.stringify([...views, await getAsk(db, CAMPAIGN, wallet(1)), await board(db, CAMPAIGN, 10), await counts(db, CAMPAIGN)]);
      for (const hidden of [TEXT, appealTextHash(TEXT), APPEAL_SIGNATURE.slice(2), OWNER_NOTE, 'record-only-marker', SIGNATURE.slice(2)]) {
        expect(everything).not.toContain(hidden);
      }
      expect((await ownerAppeals(db, CAMPAIGN))[0]).toMatchObject({ text: TEXT, ownerNote: OWNER_NOTE, outcome: 'upheld' });
      expect(JSON.stringify(await ownerAppeals(db, CAMPAIGN))).not.toContain(APPEAL_SIGNATURE.slice(2));
    });

    it('decideAsk keeps a record of up to 16 KB as private, refuses a larger one or a non-object, and today\'s callers need none', async () => {
      await createCampaign(db, terms());
      await expect(decided(1, 'hold', { record: { big: 'x'.repeat(16_384) } })).rejects.toThrow(StoreError);
      await expect(decided(2, 'hold', { record: [] as unknown as Record<string, unknown> })).rejects.toThrow(StoreError);
      expect(await decided(3, 'hold', { record: { fits: 'x'.repeat(16_000) } })).toEqual({ slot: null });
      expect(await decided(4, 'hold')).toEqual({ slot: null });
      const [stored] = await db.query<{ has: boolean }>('SELECT record IS NOT NULL AS has FROM asks WHERE wallet = $1', [wallet(3)]);
      expect(stored?.has).toBe(true);
      expect(JSON.stringify(await getAsk(db, CAMPAIGN, wallet(3)))).not.toContain('xxxxxxxx');
    });
  });
}

// The functions whose answers anyone may see. None may name a private appeal column or the ask's record (C40).
describe('C40 public query scan', () => {
  it("no public read selects text, text_hash, signature, owner_note, record, Reppo's verdict values, check_note, the submit mark or the review's private columns", async () => {
    const sources = {
      'appeals.ts': await readFile(new URL('../src/appeals.ts', import.meta.url), 'utf8'),
      'campaigns.ts': await readFile(new URL('../src/campaigns.ts', import.meta.url), 'utf8'),
    };
    const publicReads: [keyof typeof sources, string][] = [
      ['appeals.ts', 'getAppeal'],
      ['appeals.ts', 'appealStanding'],
      ['campaigns.ts', 'getAsk'],
      ['campaigns.ts', 'board'],
      ['campaigns.ts', 'counts'],
    ];
    const privateColumn = /(?<![:\w])(text|text_hash|signature|owner_note|record|reppo_score|reppo_decision|reppo_confidence|check_note|submit_started_at|unclear_submits|review_tries|review_retry_at|review_request_id|review_note)(?![\w(])|\*/;
    for (const [file, name] of publicReads) {
      const source = sources[file];
      const start = source.indexOf(`export async function ${name}(`);
      expect({ name, found: start >= 0 }).toEqual({ name, found: true });
      const end = source.indexOf('\nexport ', start + 1);
      const body = source.slice(start, end === -1 ? undefined : end);
      const queries = [...body.matchAll(/`([^`]*)`/g)].map((match) => match[1] ?? '');
      expect({ name, queries: queries.length > 0 }).toEqual({ name, queries: true });
      for (const query of queries) expect({ name, privateColumn: privateColumn.exec(query)?.[0] ?? null }).toEqual({ name, privateColumn: null });
    }
  });
});
