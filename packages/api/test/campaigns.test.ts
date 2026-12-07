// Not covered here: a real chain and a real Postgres. Wallet types, the door's sent counts and balances, and vault
// amounts come from stand-ins in the route tests; the Ethereum reader site.ts builds is run once against a local
// stand-in RPC for the calls it makes, and the Base readers are not run. Every route runs on one in-memory PGlite, which
// runs one statement at a time, so limits are not raced between two connections here (the store's own tests cover the
// atomic writes). The site's mount of these routes is covered in packages/web/test/api.test.ts. Nothing here screens a
// wallet: the worker takes asks off the queue, and its loop is not part of this package.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import type { FacilitatorClient } from '@x402/core/server';
import type { SettleResponse, SupportedResponse, VerifyResponse } from '@x402/core/types';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { appealMessage, appealTextHash, askMessage, LEAF_TYPES, leafValues, parseAddress, type Address } from '@thuli/core';
import {
  addAppeal,
  addAsk,
  addListVersion,
  APPEALS_DAY_COUNTER,
  APPEALS_DAY_MAX,
  APPEALS_PER_CAMPAIGN_DAY,
  campaignAppealsCounter,
  createCampaign,
  decideAsk,
  markListActive,
  markListPosted,
  markRelay,
  migrate,
  openMemoryDb,
  queueRelays,
  recordAppealCheck,
  settleAppeal,
  StoreError,
  takeAppeal,
  takeAsk,
  takeRelay,
  type AskDecision,
  type CampaignInput,
  type Db,
  type Queryable,
} from '@thuli/store';
import { buildClaimList } from '@thuli/worker/src/vault/claimList.ts';
import { buildRoot, publishList } from '@thuli/worker/src/vault/root.ts';
import { createApp } from '../src/app.ts';
import {
  accountReader,
  vaultReaders,
  APPEALS_PER_CALLER_HOUR,
  BASE_PUBLIC_RPC,
  ASK_CLIENT_MAX_PER_MINUTE,
  CAMPAIGN_CHAIN_READS_PER_MINUTE,
  CAMPAIGN_DOOR_READS_PER_MINUTE,
  CAMPAIGN_READS_PER_MINUTE,
  CAMPAIGN_TYPE_READS_PER_MINUTE,
  CAMPAIGNS_PATH,
  type CampaignDeps,
  type AccountReader,
  type VaultReader,
} from '../src/campaigns.ts';
import {
  AskView,
  BoardPage,
  BusyBody,
  CampaignView,
  ClosedBody,
  ErrorBody,
  ExistsAppealBody,
  ExistsBody,
  FullBody,
  NeverUsedBody,
  QueuedBody,
} from '../src/schema.ts';
import { captureLogs, expectNoDatabaseUrl, noChain, post, screenResult, socketFrom, storeDown, testnetConfig, url } from './support.ts';

/** The campaign routes never take a payment, so this facilitator only answers what the app asks at start. */
class NoPayments implements FacilitatorClient {
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: ['bazaar'], signers: {} };
  }

  async verify(): Promise<VerifyResponse> {
    throw new Error('the campaign routes never verify a payment');
  }

  async settle(): Promise<SettleResponse> {
    throw new Error('the campaign routes never settle a payment');
  }
}

const NOW = new Date('2026-11-11T12:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const CAMPAIGN = 'demo';
const CHAIN = 84532;
const VAULT = parseAddress('0x00000000000000000000000000000000000a11ce');
const HASH = `0x${'1f'.repeat(32)}`;
const NO_CAMPAIGN = '{"error":"no such campaign"}';
// Well formed, so it passes the body's shape, and signed by nobody, so checkAsk refuses it before any chain read.
const UNSIGNED = { wallet: '0x00000000000000000000000000000000000000c1', signedAt: Math.floor(Date.parse('2026-11-11T12:00:00.000Z') / 1000), signature: `0x${'ab'.repeat(65)}` };
const KEYS: PrivateKeyAccount[] = Array.from({ length: 12 }, () => privateKeyToAccount(generatePrivateKey()));
const walletOf = (index: number): Address => (KEYS[index] as PrivateKeyAccount).address;

function terms(overrides: Partial<CampaignInput> = {}): CampaignInput {
  return {
    id: CAMPAIGN,
    name: 'Thuli demo',
    chain: CHAIN,
    vault: VAULT,
    token: parseAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
    owner: parseAddress('0x00000000000000000000000000000000000000b0'),
    agent: parseAddress('0x00000000000000000000000000000000000000a9'),
    rewardPerWallet: '1000000',
    perWalletCap: '1000000',
    partialShareBps: 5000,
    maxSlots: 20,
    rulebook: 2,
    settings: {},
    status: 'open',
    opensAt: new Date(NOW.getTime() - 3_600_000),
    closesAt: new Date(NOW.getTime() + 86_400_000),
    createdAt: new Date(NOW.getTime() - 7_200_000),
    ...overrides,
  };
}

async function signedAsk(index: number, options: { campaignId?: string; signedAt?: number; wallet?: string } = {}) {
  return signedBy(KEYS[index] as PrivateKeyAccount, options);
}

async function signedBy(account: PrivateKeyAccount, options: { campaignId?: string; signedAt?: number; wallet?: string } = {}) {
  const signedAt = options.signedAt ?? NOW_SECONDS;
  const message = askMessage({ campaignId: options.campaignId ?? CAMPAIGN, wallet: account.address, signedAt });
  return { wallet: options.wallet ?? account.address, signedAt, signature: await account.signMessage({ message }) };
}

const APPEAL_TEXT = 'My funder is an exchange; this wallet is mine alone.';

/** Wallet index's appeal, signed over the five-line appeal message for the text sent, as the site signs it. */
async function signedAppeal(index: number, options: { campaignId?: string; signedAt?: number; text?: string; wallet?: string } = {}) {
  const account = KEYS[index] as PrivateKeyAccount;
  const signedAt = options.signedAt ?? NOW_SECONDS;
  const text = options.text ?? APPEAL_TEXT;
  const message = appealMessage({ campaignId: options.campaignId ?? CAMPAIGN, wallet: account.address, textHash: appealTextHash(text), signedAt });
  return { wallet: options.wallet ?? account.address, text, signedAt, signature: await account.signMessage({ message }) };
}

/** A hold for decideAsk, with the wallet filled in by the test. */
const HOLD: AskDecision = {
  campaignId: CAMPAIGN,
  wallet: '',
  action: 'hold',
  shareBps: 0,
  rule: 'A9',
  reason: 'Held while the funder is checked.',
  citedTxs: [],
  notChecked: [],
  facts: { ageDays: 400, txCount: 90, accountType: 'eoa', funder: null, burstWallets: null, groupSize: null, missing: [] },
  servRequestId: null,
};

interface Reply {
  status: number;
  text: string;
  type: string | null;
  retryAfter: string | null;
}

/** The campaign chain's reader unless a test gives its own: no address has code, and the vault is not read. */
const NO_CODE: VaultReader = {
  isContract: async () => false,
  claimed: async () => Promise.reject(new Error('this test reads no vault')),
  claimable: async () => Promise.reject(new Error('this test reads no vault')),
};

/** What a test may give an account stand-in. sent and balance may answer anything, to play a reader gone wrong. */
interface AccountStandIn {
  contract?: (address: Address) => Promise<boolean>;
  sent?: (address: Address) => Promise<unknown>;
  balance?: (address: Address) => Promise<unknown>;
}

/** An account reader stand-in, by default the Ethereum one: no address has code, and every wallet has sent one transaction. */
function accounts(standIn: AccountStandIn = {}): AccountReader {
  const contract = standIn.contract ?? (async () => false);
  return Object.assign(async (address: Address) => contract(address), {
    sentCount: (standIn.sent ?? (async () => 1)) as AccountReader['sentCount'],
    balance: (standIn.balance ?? (async () => 0n)) as AccountReader['balance'],
  });
}

/** The Base reader unless a test gives its own: every wallet is empty there, so Ethereum alone decides. */
const emptyOnBase = () => accounts({ sent: async () => 0, balance: async () => 0n });

/** Every body any test received, so the last test can search them all for a stored signature (C40). */
const seen: string[] = [];

describe('campaign routes', () => {
  let db: Db;
  beforeAll(async () => {
    db = await openMemoryDb();
    await migrate(db);
  }, 60_000);
  beforeEach(async () => {
    await db.query('TRUNCATE appeals, claim_relays, list_versions, asks, campaigns, rate_events, day_counts');
  });
  afterAll(async () => {
    await db.close();
  });

  function campaignApp(options: Partial<CampaignDeps> & { trustedHeader?: string } = {}) {
    const config = { ...testnetConfig(new NoPayments()), trustedClientHeader: options.trustedHeader ?? null };
    const app = createApp(config, {
      screen: async (wallet) => screenResult(wallet),
      readReceipt: noChain,
      now: options.now ?? (() => NOW),
      campaigns: {
        db: options.db ?? db,
        isContract: options.isContract ?? accounts(),
        baseAccounts: options.baseAccounts ?? emptyOnBase(),
        vault: 'vault' in options ? options.vault : () => NO_CODE,
      },
    });
    return async (path: string, init: RequestInit = {}, caller = '192.0.2.10'): Promise<Reply> => {
      const reply = await app.fetch(new Request(url(path), init), socketFrom(caller));
      expect(reply.headers.get('cache-control'), path).toBe('no-store');
      const text = await reply.text();
      seen.push(text);
      return { status: reply.status, text, type: reply.headers.get('content-type'), retryAfter: reply.headers.get('retry-after') };
    };
  }

  const asks = (id = CAMPAIGN) => `${CAMPAIGNS_PATH}/${id}/asks`;
  const appeals = (id = CAMPAIGN) => `${CAMPAIGNS_PATH}/${id}/appeals`;

  async function rows(sql: 'asks' | 'hour'): Promise<number> {
    const text = {
      asks: 'SELECT count(*)::int AS n FROM asks',
      hour: "SELECT count(*)::int AS n FROM rate_events WHERE bucket = 'ask-hour'",
    }[sql];
    const [row] = await db.query<{ n: number }>(text);
    return row?.n ?? -1;
  }

  async function decided(
    index: number,
    action: 'full' | 'partial' | 'hold',
    reason = 'No shared funder links this wallet.',
    campaignId = CAMPAIGN,
  ) {
    await db.query(
      `INSERT INTO asks (campaign_id, wallet, signed_at, signature, asked_at, status, attempts)
       VALUES ($1, $2, $3::bigint, $4, $5::timestamptz, 'queued', 0)`,
      [campaignId, walletOf(index), String(NOW_SECONDS), (await signedAsk(index)).signature, NOW.toISOString()],
    );
    expect(await takeAsk(db, NOW, 60, 3)).not.toBeNull();
    return decideAsk(
      db,
      {
        campaignId,
        wallet: walletOf(index),
        action,
        shareBps: { full: 10_000, partial: 5_000, hold: 0 }[action],
        rule: 'A9',
        reason,
        citedTxs: [HASH],
        notChecked: ['sharedDepositAddress'],
        facts: { ageDays: 400, txCount: 90, accountType: 'eoa', funder: null, burstWallets: null, groupSize: null, missing: [] },
        servRequestId: 'run-1',
      },
      NOW,
    );
  }

  /** Posts a list of these wallets as the campaign's next version, made active unless told otherwise. */
  async function publish(wallets: { index: number; action: 'full' | 'partial' }[], active = true, campaignId = CAMPAIGN, vault = VAULT) {
    const { entries, declaredTotal } = buildClaimList(
      wallets.map(({ index, action }) => ({ account: walletOf(index), action, shareBps: action === 'full' ? 10_000 : 5_000 })),
      { rewardPerWallet: 1_000_000n, perWalletCap: 1_000_000n, partialShareBps: 5000 },
    );
    const text = publishList(entries);
    const { root } = buildRoot(entries, vault, CHAIN);
    const version = await addListVersion(db, { campaignId, root, publishedList: text, declaredTotal: declaredTotal.toString() }, NOW);
    expect(await markListPosted(db, campaignId, version, { postTx: HASH, claimableAt: NOW_SECONDS })).toBe(true);
    if (active) expect(await markListActive(db, campaignId, version)).toBe(true);
    return { version, root, text };
  }

  it('C7, C9: an appeal signature, another campaign, a stale ask, a contract and an unreadable wallet type are refused', async () => {
    await createCampaign(db, terms());
    const send = campaignApp();
    const appeal = KEYS[0] as PrivateKeyAccount;
    const appealSigned = await appeal.signMessage({
      message: appealMessage({ campaignId: CAMPAIGN, wallet: appeal.address, textHash: appealTextHash('please'), signedAt: NOW_SECONDS }),
    });
    const cases: [unknown, string, ReturnType<typeof campaignApp>][] = [
      [{ wallet: appeal.address, signedAt: NOW_SECONDS, signature: appealSigned }, 'the signature does not match this ask', send],
      [await signedAsk(1, { campaignId: 'other' }), 'the signature does not match this ask', send],
      [await signedAsk(2, { signedAt: NOW_SECONDS - 601 }), 'the signature is too old', send],
      [await signedAsk(3), 'contract wallets cannot ask yet', campaignApp({ isContract: accounts({ contract: async () => true }) })],
      [
        await signedAsk(4),
        'the wallet type could not be checked',
        campaignApp({
          isContract: accounts({
            contract: async () => {
              throw new Error('the code read timed out');
            },
          }),
        }),
      ],
    ];
    for (const [body, cause, app] of cases) {
      const reply = await app(asks(), post(body));
      expect(reply.status).toBe(400);
      expect(JSON.parse(reply.text)).toEqual({ error: cause });
    }
    expect(await rows('asks')).toBe(0);
    expect(await rows('hour')).toBe(0);
  });

  it("C7: a wallet with code on the campaign's chain is refused as a contract, and an unreadable chain refuses", async () => {
    await createCampaign(db, terms());
    await createCampaign(db, terms({ id: 'mainnet', chain: 1 }));
    // Wallet 0 has code only on Base Sepolia, the campaign's chain; wallet 1 has code nowhere.
    const code: Record<number, Set<string>> = { 1: new Set(), [CHAIN]: new Set([walletOf(0)]) };
    const reads: number[] = [];
    const readerFor = (chainId: number, failing = false): VaultReader => ({
      isContract: async (address) => {
        reads.push(chainId);
        if (failing) throw new Error('the code read timed out');
        return code[chainId]?.has(address) ?? false;
      },
      claimed: async () => 0n,
      claimable: async () => 0n,
    });
    const onEthereum = accounts({
      contract: async (address) => {
        reads.push(1);
        return code[1]?.has(address) ?? false;
      },
    });
    const send = campaignApp({ isContract: onEthereum, vault: (chainId) => (chainId === CHAIN ? readerFor(chainId) : null) });
    const contract = await send(asks(), post(await signedAsk(0)));
    expect([contract.status, JSON.parse(contract.text)]).toEqual([400, { error: 'contract wallets cannot ask yet' }]);
    expect(reads.sort()).toEqual([1, CHAIN]);
    const plain = await send(asks(), post(await signedAsk(1)), '192.0.2.31');
    expect([plain.status, plain.text]).toEqual([202, '{"queued":true}']);

    const unreadable = [
      campaignApp({ isContract: onEthereum, vault: (chainId) => readerFor(chainId, true) }),
      campaignApp({ isContract: onEthereum, vault: () => null }),
    ];
    for (const app of unreadable) {
      const reply = await app(asks(), post(await signedAsk(2)), '192.0.2.32');
      expect([reply.status, JSON.parse(reply.text)]).toEqual([400, { error: 'the wallet type could not be checked' }]);
    }
    expect((await db.query('SELECT wallet FROM asks')).map((row) => row.wallet)).toEqual([walletOf(1)]);

    // A campaign on Ethereum itself reads Ethereum once and no other chain.
    reads.length = 0;
    const mainnetAsk = await campaignApp({ isContract: onEthereum, vault: (chainId) => readerFor(chainId, true) })(
      asks('mainnet'),
      post(await signedAsk(3, { campaignId: 'mainnet' })),
      '192.0.2.33',
    );
    expect(mainnetAsk.status).toBe(202);
    expect(reads).toEqual([1]);
  });

  it('C1: the same wallet in two spellings gets 202 then 200 exists, and one row keeps the first ask', async () => {
    await createCampaign(db, terms());
    const send = campaignApp();
    const first = await signedAsk(0, { wallet: walletOf(0).toLowerCase() });
    const queued = await send(asks(), post(first));
    expect([queued.status, JSON.parse(queued.text)]).toEqual([202, { queued: true }]);
    const again = await send(asks(), post(await signedAsk(0, { signedAt: NOW_SECONDS - 5 })));
    expect(again.status).toBe(200);
    const body = ExistsBody.parse(JSON.parse(again.text));
    expect(body.ask).toMatchObject({ wallet: walletOf(0), status: 'queued', campaignId: CAMPAIGN, action: null, slot: null });
    const stored = await db.query<{ wallet: string; signature: string }>('SELECT wallet, signature FROM asks');
    expect(stored).toEqual([{ wallet: walletOf(0), signature: first.signature }]);
  });

  it('C42: a sixth ask in an hour is 429 and writes nothing, another caller passes, and a rotating forwarded header does not help', async () => {
    await createCampaign(db, terms());
    const send = campaignApp({ trustedHeader: 'x-vercel-forwarded-for' });
    const as = (caller: string, extra: Record<string, string> = {}) => ({ 'x-vercel-forwarded-for': caller, ...extra });
    for (let index = 0; index < 5; index += 1) {
      expect((await send(asks(), post(await signedAsk(index), as('198.51.100.1')))).status).toBe(202);
    }
    const sixth = await send(asks(), post(await signedAsk(5), as('198.51.100.1')));
    expect([sixth.status, sixth.text]).toEqual([429, '{"busy":true}']);
    for (const rotated of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
      const reply = await send(asks(), post(await signedAsk(5), as('198.51.100.1', { 'x-forwarded-for': rotated })), rotated);
      expect(reply.status).toBe(429);
    }
    expect(await rows('asks')).toBe(5);
    expect((await db.query('SELECT wallet FROM asks WHERE wallet = $1', [walletOf(5)])).length).toBe(0);
    expect((await send(asks(), post(await signedAsk(5), as('198.51.100.2')))).status).toBe(202);
    expect(await rows('asks')).toBe(6);

    // The minute counts every well-formed request, a refused one too, before anything reads the chain.
    const statuses: number[] = [];
    for (let index = 0; index <= ASK_CLIENT_MAX_PER_MINUTE; index += 1) {
      statuses.push((await send(asks(), post(UNSIGNED, as('198.51.100.3')))).status);
    }
    expect(statuses).toEqual([...Array(ASK_CLIENT_MAX_PER_MINUTE).fill(400), 429]);
    const noCaller = await send(asks(), post(await signedAsk(6)));
    expect([noCaller.status, JSON.parse(noCaller.text)]).toEqual([400, { error: 'the client address could not be read' }]);
  });

  it('C24: a campaign with no slot left queues no ask, whatever the number of callers and keys, and answers 409 full', async () => {
    await createCampaign(db, terms({ maxSlots: 1 }));
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    const send = campaignApp();
    const fresh = Array.from({ length: 60 }, () => privateKeyToAccount(generatePrivateKey()));
    const statuses: string[] = [];
    for (const [index, account] of fresh.entries()) {
      const reply = await send(asks(), post(await signedBy(account)), `198.51.100.${10 + (index % 12)}`);
      statuses.push(`${reply.status} ${reply.text}`);
    }
    expect(new Set(statuses)).toEqual(new Set(['409 {"full":true}']));
    expect(statuses).toHaveLength(60);
    expect(await rows('asks')).toBe(1);
    // The wallet that already asked can still read its decision: exists beats full.
    const again = await send(asks(), post(await signedAsk(0)), '198.51.100.99');
    expect(again.status).toBe(200);
    expect(ExistsBody.parse(JSON.parse(again.text)).ask).toMatchObject({ status: 'decided', slot: 1 });
  });

  it('C42: 500 reads of one ask from one caller give 120 answers in the minute, and the vault is read once', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    await publish([{ index: 0, action: 'full' }]);
    let reads = 0;
    const reader: VaultReader = {
      ...NO_CODE,
      claimed: async () => {
        reads += 1;
        return 0n;
      },
      claimable: async (_vault, _account, amount) => {
        reads += 1;
        return amount;
      },
    };
    const send = campaignApp({ vault: () => reader });
    const counted = new Map<number, number>();
    for (let index = 0; index < 500; index += 1) {
      const reply = await send(`${asks()}/${walletOf(0)}`, {}, '198.51.100.5');
      counted.set(reply.status, (counted.get(reply.status) ?? 0) + 1);
      if (reply.status === 429) expect(reply.text).toBe('{"busy":true}');
    }
    expect(reads).toBeLessThanOrEqual(2);
    expect(Object.fromEntries(counted)).toEqual({ 200: CAMPAIGN_READS_PER_MINUTE, 429: 500 - CAMPAIGN_READS_PER_MINUTE });
  });

  it('C24: the route answers full while 200 asks wait undecided, and queues again once one of them is decided', async () => {
    await createCampaign(db, terms());
    await db.query(
      `INSERT INTO asks (campaign_id, wallet, signed_at, signature, asked_at, status, attempts)
       SELECT 'demo', '0x' || lpad(to_hex(n), 40, '0'), 1, $1, $2::timestamptz, 'queued', 0 FROM generate_series(1, 200) AS n`,
      [`0x${'ab'.repeat(65)}`, new Date(NOW.getTime() - 100_000).toISOString()],
    );
    const send = campaignApp();
    const full = await send(asks(), post(await signedAsk(0)), '198.51.100.60');
    expect([full.status, full.text]).toEqual([409, '{"full":true}']);
    const taken = await takeAsk(db, NOW, 60, 3);
    expect(await decideAsk(db, { ...HOLD, wallet: taken?.wallet as string }, NOW)).toEqual({ slot: null });
    expect((await send(asks(), post(await signedAsk(0)), '198.51.100.61')).status).toBe(202);
    expect((await send(asks(), post(await signedAsk(1)), '198.51.100.62')).text).toBe('{"full":true}');
  });

  it('C24: the route answers full at the lifetime cap, and an ask refused as full, exists or closed spends no global count', async () => {
    await createCampaign(db, terms({ maxSlots: 1 }));
    await createCampaign(db, terms({ id: 'shut', status: 'closed' }));
    await db.query(
      `INSERT INTO asks (campaign_id, wallet, signed_at, signature, asked_at, status, attempts, action, share_bps, rule, reason,
                         cited_txs, not_checked, facts, decided_at)
       SELECT 'demo', '0x' || lpad(to_hex(n), 40, '0'), 1, $1, $2::timestamptz, 'decided', 1, 'hold', 0, 'A9', 'Held.',
              '[]', '[]', $3::jsonb, $2::timestamptz
         FROM generate_series(1, 999) AS n`,
      [`0x${'ab'.repeat(65)}`, new Date(NOW.getTime() - 100_000).toISOString(), JSON.stringify(HOLD.facts)],
    );
    const send = campaignApp();
    expect((await send(asks(), post(await signedAsk(0)), '198.51.100.63')).status).toBe(202);
    const answers = [
      await send(asks(), post(await signedAsk(1)), '198.51.100.64'),
      await send(asks(), post(await signedAsk(0)), '198.51.100.65'),
      await send(asks('shut'), post(await signedAsk(2, { campaignId: 'shut' })), '198.51.100.66'),
    ];
    expect(answers.map((reply) => reply.status)).toEqual([409, 200, 409]);
    expect([answers[0]?.text, answers[2]?.text]).toEqual(['{"full":true}', '{"closed":true}']);
    expect(answers.every((reply) => reply.retryAfter === null)).toBe(true);
    expect(await db.query('SELECT name, count FROM day_counts')).toEqual([]);
  });

  it('C24, C42: 1,000 never-used wallets store nothing and take no cap, so the next honest wallet is still queued', async () => {
    await createCampaign(db, terms({ maxSlots: 3 }));
    const fresh = Array.from({ length: 1_000 }, () => privateKeyToAccount(generatePrivateKey()));
    const honest = KEYS[0] as PrivateKeyAccount;
    let clock = NOW;
    const seconds = () => Math.floor(clock.getTime() / 1000);
    const send = campaignApp({
      isContract: accounts({ sent: async (address) => (address === honest.address ? 1 : 0) }),
      now: () => clock,
    });
    const countsNow = async () => CampaignView.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`)).text)).counts;
    const before = await countsNow();
    const answers = new Map<string, number>();
    for (const [n, account] of fresh.entries()) {
      // One ask a second, five from each of 200 callers, so no caller's limit and no minute ceiling is what stops them.
      clock = new Date(NOW.getTime() + n * 1_000);
      const reply = await send(asks(), post(await signedBy(account, { signedAt: seconds() })), `198.18.0.${Math.floor(n / 5) + 1}`);
      const key = `${reply.status} ${reply.text}`;
      answers.set(key, (answers.get(key) ?? 0) + 1);
      // Stands in for the worker deciding asks as they come, so the waiting backlog is never what fills first.
      if (n % 100 === 99) {
        await db.query(
          `UPDATE asks SET status = 'decided', attempts = 1, action = 'hold', share_bps = 0, rule = 'A9', reason = 'Held.',
                  cited_txs = '[]', not_checked = '[]', facts = $1::jsonb, decided_at = asked_at
            WHERE status = 'queued'`,
          [JSON.stringify(HOLD.facts)],
        );
      }
    }
    const after = await countsNow();
    const honestReply = await send(asks(), post(await signedBy(honest, { signedAt: seconds() })), '198.51.100.67');
    expect([honestReply.status, honestReply.text]).toEqual([202, '{"queued":true}']);
    expect(Object.fromEntries(answers)).toEqual({ '200 {"neverUsed":true}': 1_000 });
    expect(after).toEqual(before);
    expect((await db.query('SELECT wallet FROM asks')).map((row) => row.wallet)).toEqual([honest.address]);
  }, 180_000);

  it('C1, C24: a wallet that has sent a transaction, or one that holds a balance, is queued, read by its canonical address', async () => {
    await createCampaign(db, terms());
    const sent = new Map<string, number>([
      [walletOf(0), 1],
      [walletOf(1), 0],
    ]);
    const held = new Map<string, bigint>([
      [walletOf(0), 0n],
      [walletOf(1), 1n],
    ]);
    const readFor: string[] = [];
    const send = campaignApp({
      isContract: accounts({
        sent: async (address) => {
          readFor.push(address);
          return sent.get(address);
        },
        balance: async (address) => held.get(address),
      }),
    });
    const used = await send(asks(), post(await signedAsk(0)), '198.51.100.80');
    const funded = await send(asks(), post(await signedAsk(1, { wallet: walletOf(1).toLowerCase() })), '198.51.100.81');
    expect([used.status, used.text, funded.status, funded.text]).toEqual([202, '{"queued":true}', 202, '{"queued":true}']);
    expect(readFor).toEqual([walletOf(0), walletOf(1)]);
    expect((await db.query<{ wallet: string }>('SELECT wallet FROM asks')).map((row) => row.wallet).sort()).toEqual([walletOf(0), walletOf(1)].sort());
  });

  it('C11, fail closed: a count or balance read that fails, is missing or is not a whole number is 503 and stores nothing', async () => {
    await createCampaign(db, terms());
    const failed = async () => Promise.reject(new Error('the read timed out'));
    const cases: AccountStandIn[] = [
      { sent: failed },
      { sent: async () => 0, balance: failed },
      // A count that says used never stands in for a balance that could not be read, nor the other way round.
      { sent: async () => 4, balance: failed },
      { sent: failed, balance: async () => 5n },
      ...[-1, 1.5, Number.NaN, 2 ** 53, '0', null, undefined, -1n].map((value) => ({ sent: async () => value })),
      ...[-1n, 0.5, '0', null, undefined].map((value) => ({ sent: async () => 0, balance: async () => value })),
    ];
    const readers: AccountReader[] = [...cases.map(accounts), (async () => false) as unknown as AccountReader];
    const fresh = readers.map(() => privateKeyToAccount(generatePrivateKey()));
    const logs = captureLogs();
    const replies: Reply[] = [];
    for (const [n, reader] of readers.entries()) {
      replies.push(await campaignApp({ isContract: reader })(asks(), post(await signedBy(fresh[n] as PrivateKeyAccount)), `198.51.100.${10 + n}`));
    }
    logs.restore();
    expect(replies.map((reply) => `${reply.status} ${reply.text}`)).toEqual(Array(readers.length).fill('503 {"busy":true}'));
    expect(await rows('asks')).toBe(0);
    expect(logs.text()).not.toContain('the read timed out');
  });

  describe('the door on Ethereum and Base', () => {
    /** Stand-ins for both chains that count their sent-count and balance reads, empty unless a test says otherwise. */
    function twoChains(options: { ethereum?: AccountStandIn; base?: AccountStandIn } = {}) {
      const reads = { ethereum: 0, base: 0 };
      const counted = (chain: 'ethereum' | 'base', read: ((address: Address) => Promise<unknown>) | undefined, empty: unknown) => async (address: Address) => {
        reads[chain] += 1;
        return read === undefined ? empty : read(address);
      };
      const reader = (chain: 'ethereum' | 'base', standIn: AccountStandIn = {}) =>
        accounts({ ...standIn, sent: counted(chain, standIn.sent, 0), balance: counted(chain, standIn.balance, 0n) });
      return { reads, isContract: reader('ethereum', options.ethereum), baseAccounts: reader('base', options.base) };
    }
    const doorPairs = async () =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM rate_events WHERE bucket = 'campaign-door-reads'"))[0]?.n ?? -1;
    const earlierPairs = async (pairs: number) => {
      await db.query(
        `INSERT INTO rate_events (bucket, client, at) SELECT 'campaign-door-reads', 'all', $1::timestamptz FROM generate_series(1, $2::int)`,
        [NOW.toISOString(), pairs],
      );
    };

    it('queues a wallet empty on Ethereum that has sent a transaction on Base, or holds only a balance there', async () => {
      await createCampaign(db, terms());
      for (const [n, base] of ([{ sent: async () => 3 }, { balance: async () => 1n }] as AccountStandIn[]).entries()) {
        const chains = twoChains({ base });
        const reply = await campaignApp(chains)(asks(), post(await signedAsk(n)), `198.51.100.${120 + n}`);
        expect([reply.status, reply.text], `case ${n}`).toEqual([202, '{"queued":true}']);
        expect(chains.reads, `case ${n}`).toEqual({ ethereum: 2, base: 2 });
      }
      expect(await rows('asks')).toBe(2);
    });

    it('queues a wallet used on Ethereum without ever reading Base', async () => {
      await createCampaign(db, terms());
      const chains = twoChains({ ethereum: { sent: async () => 1 } });
      const reply = await campaignApp(chains)(asks(), post(await signedAsk(2)), '198.51.100.122');
      expect([reply.status, reply.text]).toEqual([202, '{"queued":true}']);
      expect(chains.reads).toEqual({ ethereum: 2, base: 0 });
      expect(await doorPairs()).toBe(1);
    });

    it('answers never used only for a wallet empty on both chains, storing nothing, with all four reads counted', async () => {
      await createCampaign(db, terms());
      const chains = twoChains();
      const reply = await campaignApp(chains)(asks(), post(await signedAsk(3)), '198.51.100.123');
      expect([reply.status, reply.text]).toEqual([200, '{"neverUsed":true}']);
      expect(chains.reads).toEqual({ ethereum: 2, base: 2 });
      expect((await doorPairs()) * 2).toBe(4);
      expect(await rows('asks')).toBe(0);
    });

    it('fail closed: a Base read that fails or is not a whole number, for a wallet empty on Ethereum, is 503 busy and stores nothing', async () => {
      await createCampaign(db, terms());
      const logs = captureLogs();
      try {
        const failing: AccountStandIn[] = [
          { sent: async () => Promise.reject(new Error('the read timed out')) },
          { balance: async () => Promise.reject(new Error('the read timed out')) },
          { sent: async () => -1 },
          { balance: async () => 'lots' },
        ];
        for (const [n, base] of failing.entries()) {
          const reply = await campaignApp(twoChains({ base }))(asks(), post(await signedAsk(4 + n)), `198.51.100.${124 + n}`);
          expect([reply.status, reply.text], `case ${n}`).toEqual([503, '{"busy":true}']);
        }
      } finally {
        logs.restore();
      }
      expect(await rows('asks')).toBe(0);
    });

    it('C49: counts the Base pair against the ceiling before reading it: with 298 counted, Base is not read; with 300, Ethereum is not either', async () => {
      await createCampaign(db, terms());
      await earlierPairs(149);
      const almost = twoChains();
      const first = await campaignApp(almost)(asks(), post(await signedAsk(8)), '198.51.100.130');
      expect([first.status, first.text]).toEqual([503, '{"busy":true}']);
      expect(almost.reads).toEqual({ ethereum: 2, base: 0 });
      expect(await doorPairs()).toBe(CAMPAIGN_DOOR_READS_PER_MINUTE / 2);

      const full = twoChains();
      const second = await campaignApp(full)(asks(), post(await signedAsk(9)), '198.51.100.131');
      expect([second.status, second.text]).toEqual([503, '{"busy":true}']);
      expect(full.reads).toEqual({ ethereum: 0, base: 0 });
      expect(await rows('asks')).toBe(0);
    });
  });

  it('C24: a wallet already in the store gets exists with no door read, whatever the chain says of it now', async () => {
    await createCampaign(db, terms());
    let doorReads = 0;
    let chain: 'used' | 'never used' | 'unreadable' = 'used';
    const read = <T>(used: T, never: T) => async () => {
      doorReads += 1;
      if (chain === 'unreadable') throw new Error('the read timed out');
      return chain === 'used' ? used : never;
    };
    const send = campaignApp({ isContract: accounts({ sent: read(3, 0), balance: read(0n, 0n) }) });
    expect((await send(asks(), post(await signedAsk(0)), '198.51.100.82')).status).toBe(202);
    expect(doorReads).toBe(2);
    for (const [n, now] of (['never used', 'unreadable'] as const).entries()) {
      chain = now;
      const again = await send(asks(), post(await signedAsk(0, { signedAt: NOW_SECONDS - 5 })), `198.51.100.${83 + n}`);
      expect(again.status).toBe(200);
      expect(ExistsBody.parse(JSON.parse(again.text)).ask).toMatchObject({ wallet: walletOf(0), status: 'queued' });
    }
    expect(doorReads).toBe(2);
    const [door] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM rate_events WHERE bucket = 'campaign-door-reads'");
    expect(door?.n).toBe(1);
  });

  it('C42: door reads stop at 300 a minute across every caller with 503 busy and nothing stored, then open again', async () => {
    await createCampaign(db, terms());
    expect(CAMPAIGN_DOOR_READS_PER_MINUTE).toBe(300);
    let doorReads = 0;
    const counted = <T>(value: T) => async () => {
      doorReads += 1;
      return value;
    };
    let clock = NOW;
    const send = campaignApp({ isContract: accounts({ sent: counted(1), balance: counted(0n) }), now: () => clock });
    const asksInMinute = CAMPAIGN_DOOR_READS_PER_MINUTE / 2;
    const fresh = Array.from({ length: asksInMinute + 2 }, () => privateKeyToAccount(generatePrivateKey()));
    const statuses: string[] = [];
    for (const [n, account] of fresh.slice(0, asksInMinute + 1).entries()) {
      const reply = await send(asks(), post(await signedBy(account)), `198.18.1.${Math.floor(n / 5) + 1}`);
      statuses.push(`${reply.status} ${reply.text}`);
    }
    expect(statuses).toEqual([...Array(asksInMinute).fill('202 {"queued":true}'), '503 {"busy":true}']);
    expect(doorReads).toBe(CAMPAIGN_DOOR_READS_PER_MINUTE);
    expect(await rows('asks')).toBe(asksInMinute);
    clock = new Date(NOW.getTime() + 61_000);
    const later = await send(asks(), post(await signedBy(fresh[asksInMinute + 1] as PrivateKeyAccount)), '198.18.1.200');
    expect([later.status, later.text]).toEqual([202, '{"queued":true}']);
    expect(doorReads).toBe(CAMPAIGN_DOOR_READS_PER_MINUTE + 2);
  });

  it('C24, C42: wallet-type reads stop at 600 a minute across both POST routes and every caller, with 503 busy and no read, one count per chain read', async () => {
    expect(CAMPAIGN_TYPE_READS_PER_MINUTE).toBe(600);
    await createCampaign(db, terms());
    await createCampaign(db, terms({ id: 'eth', chain: 1 }));
    // The appealing wallets hold decided asks, so their appeals reach the wallet-type read at all.
    for (const [index, campaignId] of [[2, 'eth'], [3, 'eth'], [5, CAMPAIGN]] as const) {
      expect(await decided(index, 'hold', undefined, campaignId)).toEqual({ slot: null });
    }
    let typeReads = 0;
    const code = async () => {
      typeReads += 1;
      return false;
    };
    let clock = NOW;
    const send = campaignApp({ isContract: accounts({ contract: code }), vault: () => ({ ...NO_CODE, isContract: code }), now: () => clock });
    // Other callers' reads earlier in the same minute, all but one of the 600.
    const earlier = async (count: number) => {
      await db.query(
        `INSERT INTO rate_events (bucket, client, at) SELECT 'campaign-type-reads', 'all', $1::timestamptz FROM generate_series(1, $2::int)`,
        [clock.toISOString(), count],
      );
    };
    const counted = async () =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM rate_events WHERE bucket = 'campaign-type-reads'"))[0]?.n;

    // Asks, on an Ethereum campaign, where one check reads one chain: the 600th is read, the 601st is not.
    await earlier(599);
    expect((await send(asks('eth'), post(await signedAsk(0, { campaignId: 'eth' })), '198.51.100.91')).status).toBe(202);
    expect(typeReads).toBe(1);
    expect(await send(asks('eth'), post(await signedAsk(1, { campaignId: 'eth' })), '198.51.100.92')).toMatchObject({ status: 503, text: '{"busy":true}' });
    expect(typeReads).toBe(1);
    expect(await rows('asks')).toBe(3 + 1);

    // Appeals, the next minute: the 600th is read, the 601st is not.
    clock = new Date(NOW.getTime() + 61_000);
    await earlier(599);
    expect((await send(appeals('eth'), post(await signedAppeal(2, { campaignId: 'eth', signedAt: NOW_SECONDS + 61 })), '198.51.100.93')).status).not.toBe(503);
    expect(typeReads).toBe(2);
    expect(await send(appeals('eth'), post(await signedAppeal(3, { campaignId: 'eth', signedAt: NOW_SECONDS + 61 })), '198.51.100.94')).toMatchObject({
      status: 503,
      text: '{"busy":true}',
    });
    expect(typeReads).toBe(2);

    // A campaign on another chain reads two chains, so with one read left in the minute its check reads neither.
    clock = new Date(NOW.getTime() + 122_000);
    await earlier(599);
    expect(await send(asks(), post(await signedAsk(4, { signedAt: NOW_SECONDS + 122 })), '198.51.100.95')).toMatchObject({ status: 503, text: '{"busy":true}' });
    expect(await send(appeals(), post(await signedAppeal(5, { signedAt: NOW_SECONDS + 122 })), '198.51.100.96')).toMatchObject({ status: 503, text: '{"busy":true}' });
    expect(typeReads).toBe(2);

    // A bad signature reads nothing and takes no count, past the ceiling or not.
    const before = await counted();
    expect((await send(asks(), post(UNSIGNED), '198.51.100.97')).status).toBe(400);
    expect((await send(appeals(), post({ ...UNSIGNED, text: APPEAL_TEXT }), '198.51.100.98')).status).toBe(400);
    expect(await counted()).toBe(before);
    expect(typeReads).toBe(2);
  });

  it('fails closed when the wallet-type count cannot be read: 503 busy and no read', async () => {
    await createCampaign(db, terms());
    expect(await decided(7, 'hold')).toEqual({ slot: null });
    let typeReads = 0;
    const code = async () => {
      typeReads += 1;
      return false;
    };
    const logs = captureLogs();
    try {
      // The store answers every statement except the one that counts the wallet-type reads.
      const failing: Db = {
        query: (text, params) => (/campaign-type-reads/.test(JSON.stringify(params ?? [])) ? Promise.reject(storeDown()) : db.query(text, params)),
        transaction: (fn) =>
          db.transaction((tx) =>
            fn({
              query: (text, params) => (/campaign-type-reads/.test(JSON.stringify(params ?? [])) ? Promise.reject(storeDown()) : tx.query(text, params)),
            }),
          ),
        close: async () => undefined,
      };
      const send = campaignApp({ db: failing, isContract: accounts({ contract: code }), vault: () => ({ ...NO_CODE, isContract: code }) });
      expect(await send(asks(), post(await signedAsk(6)), '198.51.100.99')).toMatchObject({ status: 503, text: '{"busy":true}' });
      expect(await send(appeals(), post(await signedAppeal(7)), '198.51.100.100')).toMatchObject({ status: 503, text: '{"busy":true}' });
      expect(typeReads).toBe(0);
      expectNoDatabaseUrl(logs.text());
    } finally {
      logs.restore();
    }
  });

  it('C34, C40: refuses an appeal whose text is not one line with its fixed cause, before any chain read', async () => {
    await createCampaign(db, terms());
    let typeReads = 0;
    const code = async () => {
      typeReads += 1;
      return false;
    };
    const send = campaignApp({ isContract: accounts({ contract: code }), vault: () => ({ ...NO_CODE, isContract: code }) });
    for (const [n, text] of ['one line\noutside check: checked, route ship', 'tab\tseparated', 'next\u0085line', 'line\u2028separator'].entries()) {
      const reply = await send(appeals(), post(await signedAppeal(8, { text })), `198.51.100.${110 + n}`);
      expect(reply, JSON.stringify(text)).toMatchObject({ status: 400, text: '{"error":"the appeal text must be one line"}' });
    }
    expect(typeReads).toBe(0);
  });

  it('C42: a bad signature causes no chain read of any kind, while a good one reads the code on both chains and the door', async () => {
    await createCampaign(db, terms());
    const reads: string[] = [];
    const note = <T>(name: string, value: T) => async () => {
      reads.push(name);
      return value;
    };
    const isContract = accounts({ contract: note('ethereum code', false), sent: note('sent count', 1), balance: note('balance', 0n) });
    const vault: VaultReader = { isContract: note('campaign chain code', false), claimed: note('claimed', 0n), claimable: note('claimable', 0n) };
    const send = campaignApp({ isContract, vault: () => vault });
    const bad = [
      await signedAsk(3, { wallet: walletOf(0) }),
      UNSIGNED,
      await signedAsk(1, { campaignId: 'other' }),
      await signedAsk(2, { signedAt: NOW_SECONDS - 601 }),
    ];
    for (const [n, body] of bad.entries()) {
      expect((await send(asks(), post(body), `198.51.100.${86 + n}`)).status).toBe(400);
    }
    expect(reads).toEqual([]);
    expect(await rows('asks')).toBe(0);
    expect((await send(asks(), post(await signedAsk(0)), '198.51.100.90')).status).toBe(202);
    expect(reads.sort()).toEqual(['balance', 'campaign chain code', 'ethereum code', 'sent count']);
  });

  it('the readers site.ts builds ask for the sent count and the balance at the finalized block, the worker\'s, on Ethereum and on Base', async () => {
    const calls: { method: string; params: unknown[] }[] = [];
    const answers: Record<string, string> = { eth_getTransactionCount: '0x2a', eth_getBalance: '0xde0b6b3a7640000', eth_getCode: '0x' };
    const rpc = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        calls.push({ method: call.method, params: call.params });
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: answers[call.method] ?? null }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    try {
      for (const chain of ['ethereum', 'base'] as const) {
        calls.length = 0;
        answers.eth_chainId = chain === 'ethereum' ? '0x1' : '0x2105';
        const reader = accountReader(`http://127.0.0.1:${(rpc.address() as AddressInfo).port}`, chain);
        expect(await reader.sentCount(walletOf(0)), chain).toBe(42);
        expect(await reader.balance(walletOf(0)), chain).toBe(10n ** 18n);
        expect(await reader(walletOf(0)), chain).toBe(false);
        // The chain id is asked once, before the first read. The wallet-type check keeps the tag it always had.
        expect(calls, chain).toEqual([
          { method: 'eth_chainId', params: undefined },
          { method: 'eth_getTransactionCount', params: [walletOf(0), 'finalized'] },
          { method: 'eth_getBalance', params: [walletOf(0), 'finalized'] },
          { method: 'eth_getCode', params: [walletOf(0), 'latest'] },
        ]);
      }
      expect(BASE_PUBLIC_RPC).toBe('https://mainnet.base.org');
    } finally {
      await new Promise((resolve) => rpc.close(resolve));
    }
  });

  it('a door reader answers nothing from an endpoint of another chain, and asks the chain id again after a read of it that failed (C2)', async () => {
    const methods: string[] = [];
    const answers: Record<string, string | null> = { eth_chainId: '0x14a34', eth_getTransactionCount: '0x2a', eth_getBalance: '0xde0b6b3a7640000', eth_getCode: '0x' };
    const rpc = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const call = JSON.parse(body) as { id: number; method: string };
        methods.push(call.method);
        const result = answers[call.method];
        if (result === null) {
          response.statusCode = 503;
          response.end('down');
          return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    const chainIdReads = () => methods.filter((method) => method === 'eth_chainId').length;
    try {
      // Base Sepolia behind the setting for Base: faucet money would otherwise let a wallet through the door.
      const onSepolia = accountReader(url, 'base');
      await expect(onSepolia.sentCount(walletOf(0))).rejects.toThrow('the endpoint is on another chain');
      await expect(onSepolia.balance(walletOf(0))).rejects.toThrow('the endpoint is on another chain');
      await expect(onSepolia(walletOf(0))).rejects.toThrow('the endpoint is on another chain');
      expect(methods).toEqual(['eth_chainId']);

      // A chain id read that only failed is asked again, and once it is right it is not asked a third time.
      methods.length = 0;
      answers.eth_chainId = null;
      const flaky = accountReader(url, 'base');
      await expect(flaky.sentCount(walletOf(0))).rejects.toThrow();
      expect(methods.every((method) => method === 'eth_chainId')).toBe(true);
      answers.eth_chainId = '0x2105';
      expect(await flaky.sentCount(walletOf(0))).toBe(42);
      const asked = chainIdReads();
      expect(await flaky.balance(walletOf(0))).toBe(10n ** 18n);
      expect(await flaky(walletOf(0))).toBe(false);
      expect(chainIdReads()).toBe(asked);
    } finally {
      await new Promise((resolve) => rpc.close(resolve));
    }
  });

  it('a door reader does not follow an HTTP redirect to another host (C38)', async () => {
    let reached = 0;
    const elsewhere = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        reached += 1;
        const call = JSON.parse(body) as { id: number; method: string };
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: call.method === 'eth_chainId' ? '0x1' : '0x2a' }));
      });
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    const redirecting = createServer((request, response) => {
      request.resume();
      response.statusCode = 307;
      response.setHeader('location', `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/`);
      response.end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      const reader = accountReader(`http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`, 'ethereum');
      await expect(reader.sentCount(walletOf(0))).rejects.toThrow();
      expect(reached).toBe(0);
    } finally {
      await new Promise((resolve) => redirecting.close(resolve));
      await new Promise((resolve) => elsewhere.close(resolve));
    }
  });

  it('a vault reader answers nothing from an endpoint of another chain, and does not follow a redirect (C2, C38)', async () => {
    const methods: string[] = [];
    let chainId = '0x14a34';
    const node = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const call = JSON.parse(body) as { id: number; method: string };
        methods.push(call.method);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: call.method === 'eth_chainId' ? chainId : '0x' }));
      });
    });
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    const redirecting = createServer((request, response) => {
      request.resume();
      response.statusCode = 307;
      response.setHeader('location', `http://127.0.0.1:${(node.address() as AddressInfo).port}/`);
      response.end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      // Base Sepolia behind the setting for Base: the reader for chain 8453 asks the id and stops there.
      const wrong = vaultReaders(`http://127.0.0.1:${(node.address() as AddressInfo).port}`)(8453);
      await expect(wrong?.isContract(walletOf(0))).rejects.toThrow('the endpoint is on another chain');
      await expect(wrong?.claimed(walletOf(1), walletOf(0))).rejects.toThrow('the endpoint is on another chain');
      await expect(wrong?.claimable(walletOf(1), walletOf(0), 1n)).rejects.toThrow('the endpoint is on another chain');
      expect(methods).toEqual(['eth_chainId']);

      // On its own chain the same endpoint is read.
      methods.length = 0;
      chainId = '0x2105';
      const right = vaultReaders(`http://127.0.0.1:${(node.address() as AddressInfo).port}`)(8453);
      expect(await right?.isContract(walletOf(0))).toBe(false);
      expect(methods).toEqual(['eth_chainId', 'eth_getCode']);

      methods.length = 0;
      const redirected = vaultReaders(`http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`)(8453);
      await expect(redirected?.isContract(walletOf(0))).rejects.toThrow();
      expect(methods).toEqual([]);
    } finally {
      await new Promise((resolve) => redirecting.close(resolve));
      await new Promise((resolve) => node.close(resolve));
    }
  });

  it('C42: the minute is counted before the body is read, so the 21st malformed body in a minute is 429', async () => {
    await createCampaign(db, terms());
    const send = campaignApp();
    const statuses: number[] = [];
    for (let index = 0; index <= ASK_CLIENT_MAX_PER_MINUTE; index += 1) {
      const body = index % 2 === 0 ? 'not json' : { wallet: 'x' };
      statuses.push((await send(asks(), post(body), '198.51.100.70')).status);
    }
    expect(statuses).toEqual([...Array(ASK_CLIENT_MAX_PER_MINUTE).fill(400), 429]);
    // The size check still comes first, and counts nothing.
    expect((await send(asks(), post({ wallet: 'x'.repeat(2_000) }), '198.51.100.71')).status).toBe(413);
    const [counted] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM rate_events WHERE client = '198.51.100.71'");
    expect(counted?.n).toBe(0);
  });

  it('C34: counts carry the appeals and each ask and board row its appeal, and an outside note with markup leaves as null', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    expect(await decided(1, 'hold')).toEqual({ slot: null });
    const filed = await signedAppeal(0);
    expect(await addAppeal(db, { ...filed, campaignId: CAMPAIGN, textHash: appealTextHash(filed.text) }, NOW)).toBe('queued');
    expect(await takeAppeal(db, NOW, 300, 6)).toMatchObject({ wallet: walletOf(0) });
    const note = 'The hold rests on a funder count alone.';
    expect(await recordAppealCheck(db, { campaignId: CAMPAIGN, wallet: walletOf(0) }, { evalId: 'eval_1', route: 'block', note, creditsCharged: 4 }, NOW)).toBe(true);
    const send = campaignApp();
    const view = CampaignView.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`)).text));
    expect(view.counts.appeals).toEqual({ filed: 1, checked: 1, block: 1, reversed: 0 });
    const appealed = AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text));
    expect(appealed.ask.appeal).toEqual({
      filedAt: NOW.toISOString(),
      checkStatus: 'checked',
      reppoRoute: 'block',
      reppoNote: note,
      reppoEvalId: 'eval_1',
      checkedAt: NOW.toISOString(),
      outcome: 'open',
      newAction: null,
      settledAt: null,
      review: null,
    });
    expect(AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(1)}`)).text)).ask.appeal).toBeNull();
    const page = BoardPage.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)).text));
    expect(new Map(page.asks.map((ask) => [ask.wallet, ask.appeal?.reppoRoute ?? null]))).toEqual(
      new Map([
        [walletOf(0), 'block'],
        [walletOf(1), null],
      ]),
    );
    // A note from the other service is model text: one that is not plain text never leaves, even if it was stored.
    await db.query("UPDATE appeals SET reppo_note = '<img src=x onerror=alert(1)>' WHERE wallet = $1", [walletOf(0)]);
    expect(AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text)).ask.appeal?.reppoNote).toBeNull();
  });

  it('C17, C34, C40: a kept appeal review shows as advice on every public view, without its run id, and never with a text that is not plain', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const filed = await signedAppeal(0);
    expect(await addAppeal(db, { ...filed, campaignId: CAMPAIGN, textHash: appealTextHash(filed.text) }, NOW)).toBe('queued');
    const reason = 'Two wallets sharing one funder is common for a family, and neither swept to a collector.';
    const gap = 'The reason names a sweep the record does not show.';
    await db.query(
      `UPDATE appeals SET review_tries = 1, review_advice = 'reverse', review_reason = $2, review_kind = 'judged', review_second_action = 'partial',
              review_reason_backed = false, review_gap = $3, review_request_id = 'run-marker-77', reviewed_at = $4::timestamptz
        WHERE wallet = $1`,
      [walletOf(0), reason, gap, NOW.toISOString()],
    );
    const send = campaignApp();
    const review = { advice: 'reverse', reason, kind: 'judged', secondAction: 'partial', reasonBacked: false, gap, reviewedAt: NOW.toISOString() };
    const replies = [await send(`${asks()}/${walletOf(0)}`), await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`), await send(appeals(), post(filed), '198.51.100.176')];
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect(AskView.parse(JSON.parse(replies[0]?.text ?? '')).ask.appeal?.review).toEqual(review);
    expect(BoardPage.parse(JSON.parse(replies[1]?.text ?? '')).asks[0]?.appeal?.review).toEqual(review);
    expect(ExistsAppealBody.parse(JSON.parse(replies[2]?.text ?? '')).appeal.review).toEqual(review);
    for (const reply of replies) expect(reply.text).not.toMatch(/run-marker-77|requestId|reviewTries|reviewNote/);
    // Advice only: the ask is still the hold it was, and the appeal is still open for the owner.
    expect(AskView.parse(JSON.parse(replies[0]?.text ?? '')).ask).toMatchObject({ action: 'hold', appeal: { outcome: 'open', newAction: null } });
    // Model text is checked again on the way out. A gap that is not plain leaves as null; a reason that is not takes the review with it.
    await db.query("UPDATE appeals SET review_gap = '<img src=x onerror=alert(1)>' WHERE wallet = $1", [walletOf(0)]);
    expect(AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text)).ask.appeal?.review).toEqual({ ...review, gap: null });
    await db.query("UPDATE appeals SET review_reason = 'See https://example.com for more' WHERE wallet = $1", [walletOf(0)]);
    expect(AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text)).ask.appeal?.review).toBeNull();
  });

  it('C23, C34, C40: a checked appeal whose route Thuli does not know passes every public view with reppoRoute null', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const filed = await signedAppeal(0);
    expect(await addAppeal(db, { ...filed, campaignId: CAMPAIGN, textHash: appealTextHash(filed.text) }, NOW)).toBe('queued');
    expect(await takeAppeal(db, NOW, 300, 6)).toMatchObject({ wallet: walletOf(0) });
    const check = { evalId: 'eval_4', route: null, note: null, creditsCharged: 4, score: 41, decision: 'verdict-marker', confidence: 'low' as const };
    expect(await recordAppealCheck(db, { campaignId: CAMPAIGN, wallet: walletOf(0) }, check, NOW)).toBe(true);
    const send = campaignApp();
    const shown = { checkStatus: 'checked', reppoRoute: null, reppoNote: null, reppoEvalId: 'eval_4', checkedAt: NOW.toISOString(), outcome: 'open' };
    const replies = [
      await send(`${asks()}/${walletOf(0)}`),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`),
      await send(appeals(), post(filed), '198.51.100.175'),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    expect(AskView.parse(JSON.parse(replies[0]?.text ?? '')).ask.appeal).toMatchObject(shown);
    expect(BoardPage.parse(JSON.parse(replies[1]?.text ?? '')).asks[0]?.appeal).toMatchObject(shown);
    expect(ExistsAppealBody.parse(JSON.parse(replies[2]?.text ?? '')).appeal).toMatchObject(shown);
    expect(CampaignView.parse(JSON.parse(replies[3]?.text ?? '')).counts.appeals).toEqual({ filed: 1, checked: 1, block: 0, reversed: 0 });
    for (const reply of replies) expect(reply.text).not.toMatch(/verdict-marker|"low"|Score|Confidence|Decision/);
  });

  it('the appeals route answers queued, exists, approved, undecided, no ask, no campaign and each refusal, each in its shape', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    expect(await decided(1, 'full')).toEqual({ slot: 1 });
    expect(await decided(2, 'partial')).toEqual({ slot: 2 });
    expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: walletOf(3), signedAt: NOW_SECONDS, signature: (await signedAsk(3)).signature }, NOW)).toBe('queued');
    const send = campaignApp();
    const at = (n: number) => `198.51.100.${100 + n}`;
    const queued = await send(appeals(), post(await signedAppeal(0)), at(0));
    expect([queued.status, queued.text]).toEqual([202, '{"queued":true}']);
    const again = await send(appeals(), post(await signedAppeal(0, { text: 'A second try.' })), at(1));
    expect(again.status).toBe(200);
    expect(ExistsAppealBody.parse(JSON.parse(again.text)).appeal).toMatchObject({ checkStatus: 'queued', outcome: 'open' });
    const answers: [number, string, Reply][] = [
      [202, '{"queued":true}', await send(appeals(), post(await signedAppeal(2)), at(2))],
      [409, '{"approved":true}', await send(appeals(), post(await signedAppeal(1)), at(3))],
      [409, '{"undecided":true}', await send(appeals(), post(await signedAppeal(3)), at(4))],
      [404, '{"error":"no ask from this wallet"}', await send(appeals(), post(await signedAppeal(5)), at(5))],
      [404, NO_CAMPAIGN, await send(appeals('nope'), post(await signedAppeal(0, { campaignId: 'nope' })), at(6))],
      [400, '{"error":"the signature is too old"}', await send(appeals(), post(await signedAppeal(4, { signedAt: NOW_SECONDS - 601 })), at(7))],
      [
        400,
        '{"error":"the appeal text contained a link, markup or control characters"}',
        await send(appeals(), post(await signedAppeal(4, { text: 'See https://evil.example' })), at(8)),
      ],
      [400, '{"error":"the appeal text is empty"}', await send(appeals(), post(await signedAppeal(4, { text: '   ' })), at(9))],
      [400, '{"error":"the body must be exactly {\\"wallet\\", \\"text\\", \\"signedAt\\", \\"signature\\"}"}', await send(appeals(), post({ ...(await signedAppeal(4)), extra: 1 }), at(10))],
      [400, '{"error":"the body must be JSON like {\\"wallet\\": \\"0x...\\", \\"text\\": \\"...\\", \\"signedAt\\": 0, \\"signature\\": \\"0x...\\"}"}', await send(appeals(), post('not json'), at(11))],
      [413, '{"error":"the body is too large"}', await send(appeals(), post({ ...(await signedAppeal(4)), text: 'x'.repeat(2_100) }), at(12))],
    ];
    for (const [status, text, reply] of answers) expect([reply.status, reply.text]).toEqual([status, text]);
    expect((await db.query('SELECT wallet FROM appeals ORDER BY wallet')).length).toBe(2);
  });

  it('C24, C42: a caller files two appeals an hour, the day takes 20, and the 21st is 429 with Retry-After to midnight', async () => {
    await createCampaign(db, terms());
    for (const n of [0, 1, 2, 3, 4]) expect(await decided(n, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    expect(APPEALS_PER_CALLER_HOUR).toBe(2);
    const one = '198.51.100.120';
    expect((await send(appeals(), post(await signedAppeal(0)), one)).status).toBe(202);
    expect((await send(appeals(), post(await signedAppeal(1)), one)).status).toBe(202);
    const third = await send(appeals(), post(await signedAppeal(2)), one);
    expect([third.status, third.text, third.retryAfter]).toEqual([429, '{"busy":true}', null]);
    expect((await db.query('SELECT wallet FROM appeals WHERE wallet = $1', [walletOf(2)])).length).toBe(0);

    // Stands in for the appeals other campaigns filed today.
    await db.query('UPDATE day_counts SET count = $1 WHERE name = $2', [APPEALS_DAY_MAX - 1, APPEALS_DAY_COUNTER]);
    expect((await send(appeals(), post(await signedAppeal(2)), '198.51.100.121')).status).toBe(202);
    const past = await send(appeals(), post(await signedAppeal(3)), '198.51.100.122');
    expect([past.status, past.text, past.retryAfter]).toEqual([429, '{"busy":true}', '43200']);
    expect((await db.query('SELECT wallet FROM appeals WHERE wallet = $1', [walletOf(3)])).length).toBe(0);
  });

  it('C9: a contract wallet on either chain cannot appeal, an unreadable one is refused, and a bad signature reads no chain', async () => {
    await createCampaign(db, terms());
    for (const n of [0, 1, 2, 3]) expect(await decided(n, 'hold')).toEqual({ slot: null });
    let reads = 0;
    const counting = (contract: boolean, failing = false) => async () => {
      reads += 1;
      if (failing) throw new Error('the code read timed out');
      return contract;
    };
    const reader = (contract: boolean, failing = false): VaultReader => ({ ...NO_CODE, isContract: counting(contract, failing) });
    const cases: [ReturnType<typeof campaignApp>, string][] = [
      [campaignApp({ isContract: accounts({ contract: counting(true) }), vault: () => reader(false) }), 'contract wallets cannot appeal yet'],
      [campaignApp({ isContract: accounts({ contract: counting(false) }), vault: () => reader(true) }), 'contract wallets cannot appeal yet'],
      [campaignApp({ isContract: accounts({ contract: counting(false) }), vault: () => reader(false, true) }), 'the wallet type could not be checked'],
    ];
    for (const [index, [send, cause]] of cases.entries()) {
      const reply = await send(appeals(), post(await signedAppeal(index)), `198.51.100.${130 + index}`);
      expect([reply.status, JSON.parse(reply.text)]).toEqual([400, { error: cause }]);
    }
    expect(reads).toBe(6);
    reads = 0;
    const stranger = await signedAppeal(3, { wallet: walletOf(0) });
    const send = campaignApp({ isContract: accounts({ contract: counting(false) }), vault: () => reader(false) });
    const forged = await send(appeals(), post(stranger), '198.51.100.140');
    expect([forged.status, JSON.parse(forged.text)]).toEqual([400, { error: 'the signature does not match this appeal' }]);
    expect(reads).toBe(0);
    expect(await db.query('SELECT wallet FROM appeals')).toEqual([]);
  });

  describe('the appeal route asks the store before it reads a chain (C49)', () => {
    /** Wallet-type stand-ins for both chains that count their reads, and the type-read and hour counts as stored. */
    function countedTypes() {
      const reads = { n: 0 };
      const code = async () => {
        reads.n += 1;
        return false;
      };
      return { reads, deps: { isContract: accounts({ contract: code }), vault: () => ({ ...NO_CODE, isContract: code }) } };
    }
    const bucket = async (name: string) =>
      (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM rate_events WHERE bucket = $1', [name]))[0]?.n ?? -1;
    const freshAppeal = async (account: PrivateKeyAccount) => {
      const message = appealMessage({ campaignId: CAMPAIGN, wallet: account.address, textHash: appealTextHash(APPEAL_TEXT), signedAt: NOW_SECONDS });
      return { wallet: account.address, text: APPEAL_TEXT, signedAt: NOW_SECONDS, signature: await account.signMessage({ message }) };
    };

    it('answers a valid signature from a key with no ask from the store alone: no chain read, no type-read count, no hour', async () => {
      await createCampaign(db, terms());
      const types = countedTypes();
      const reply = await campaignApp(types.deps)(appeals(), post(await freshAppeal(privateKeyToAccount(generatePrivateKey()))), '198.51.100.170');
      expect([reply.status, reply.text]).toEqual([404, '{"error":"no ask from this wallet"}']);
      expect(types.reads.n).toBe(0);
      expect(await bucket('campaign-type-reads')).toBe(0);
      expect(await bucket('appeal-hour')).toBe(0);
    });

    it('lets 700 such appeals in one minute from 35 callers leave a real ask and a real appeal answered, not busy', { timeout: 120_000 }, async () => {
      await createCampaign(db, terms());
      expect(await decided(0, 'hold')).toEqual({ slot: null });
      const types = countedTypes();
      const send = campaignApp(types.deps);
      const answers = new Map<string, number>();
      for (let n = 0; n < 700; n += 1) {
        const reply = await send(appeals(), post(await freshAppeal(privateKeyToAccount(generatePrivateKey()))), `198.18.2.${Math.floor(n / 20) + 1}`);
        answers.set(`${reply.status} ${reply.text}`, (answers.get(`${reply.status} ${reply.text}`) ?? 0) + 1);
      }
      expect(Object.fromEntries(answers)).toEqual({ '404 {"error":"no ask from this wallet"}': 700 });
      expect(types.reads.n).toBe(0);
      expect(await bucket('campaign-type-reads')).toBe(0);

      const ask = await send(asks(), post(await signedAsk(1)), '198.51.100.171');
      expect([ask.status, ask.text]).toEqual([202, '{"queued":true}']);
      const appeal = await send(appeals(), post(await signedAppeal(0)), '198.51.100.172');
      expect([appeal.status, appeal.text]).toEqual([202, '{"queued":true}']);
      expect(types.reads.n).toBe(4);
    });

    it('answers an undecided ask, a full approval and a second appeal exactly as before, with no chain read and no hour', async () => {
      await createCampaign(db, terms());
      expect(await decided(0, 'hold')).toEqual({ slot: null });
      expect(await decided(1, 'full')).toEqual({ slot: 1 });
      expect(await addAsk(db, { campaignId: CAMPAIGN, wallet: walletOf(2), signedAt: NOW_SECONDS, signature: (await signedAsk(2)).signature }, NOW)).toBe('queued');
      const first = await campaignApp()(appeals(), post(await signedAppeal(0)), '198.51.100.173');
      expect(first.status).toBe(202);
      const typesBefore = await bucket('campaign-type-reads');
      const hourBefore = await bucket('appeal-hour');
      const types = countedTypes();
      const send = campaignApp(types.deps);
      const undecided = await send(appeals(), post(await signedAppeal(2)), '198.51.100.174');
      expect([undecided.status, undecided.text]).toEqual([409, '{"undecided":true}']);
      const approved = await send(appeals(), post(await signedAppeal(1)), '198.51.100.175');
      expect([approved.status, approved.text]).toEqual([409, '{"approved":true}']);
      const again = await send(appeals(), post(await signedAppeal(0, { text: 'A second try.' })), '198.51.100.176');
      expect(again.status).toBe(200);
      expect(ExistsAppealBody.parse(JSON.parse(again.text)).appeal).toMatchObject({ checkStatus: 'queued', outcome: 'open' });
      expect(types.reads.n).toBe(0);
      expect(await bucket('campaign-type-reads')).toBe(typesBefore);
      expect(await bucket('appeal-hour')).toBe(hourBefore);
    });

    it('reads and counts an open ask\'s wallet types first, then the caller\'s hour, then queues it', async () => {
      await createCampaign(db, terms());
      for (const n of [0, 1]) expect(await decided(n, 'hold')).toEqual({ slot: null });
      const types = countedTypes();
      const send = campaignApp(types.deps);
      // A caller with no hour left: the types are read and counted before the hour refuses.
      for (let n = 0; n < APPEALS_PER_CALLER_HOUR; n += 1) {
        await db.query("INSERT INTO rate_events (bucket, client, at) VALUES ('appeal-hour', '198.51.100.177', $1::timestamptz)", [NOW.toISOString()]);
      }
      const late = await send(appeals(), post(await signedAppeal(0)), '198.51.100.177');
      expect([late.status, late.text]).toEqual([429, '{"busy":true}']);
      expect([types.reads.n, await bucket('campaign-type-reads')]).toEqual([2, 2]);
      const queued = await send(appeals(), post(await signedAppeal(1)), '198.51.100.178');
      expect([queued.status, queued.text]).toEqual([202, '{"queued":true}']);
      expect([types.reads.n, await bucket('campaign-type-reads'), await bucket('appeal-hour')]).toEqual([4, 4, APPEALS_PER_CALLER_HOUR + 1]);
    });

    it('looks nothing up and reads no chain for a bad signature', async () => {
      await createCampaign(db, terms());
      expect(await decided(0, 'hold')).toEqual({ slot: null });
      const lookups: string[] = [];
      const watched: Db = {
        query: (text, params) => {
          if (/FROM asks a WHERE/.test(text)) lookups.push(text);
          return db.query(text, params);
        },
        transaction: (fn) => db.transaction(fn),
        close: async () => undefined,
      };
      const types = countedTypes();
      const send = campaignApp({ ...types.deps, db: watched });
      const forged = await send(appeals(), post(await signedAppeal(1, { wallet: walletOf(0) })), '198.51.100.179');
      expect([forged.status, JSON.parse(forged.text)]).toEqual([400, { error: 'the signature does not match this appeal' }]);
      expect(lookups).toEqual([]);
      expect(types.reads.n).toBe(0);
      // A good signature is looked up once, before its reads.
      expect((await send(appeals(), post(await signedAppeal(0)), '198.51.100.180')).status).toBe(202);
      expect(lookups).toHaveLength(1);
    });

    it("logs which share is used: this campaign's for today, or the day's across every campaign", async () => {
      await createCampaign(db, terms());
      for (const n of [0, 1]) expect(await decided(n, 'hold')).toEqual({ slot: null });
      const day = NOW.toISOString().slice(0, 10);
      const logs = captureLogs();
      try {
        await db.query('INSERT INTO day_counts (day, name, count) VALUES ($1::date, $2, $3)', [day, campaignAppealsCounter(CAMPAIGN), APPEALS_PER_CAMPAIGN_DAY]);
        const ownShare = await campaignApp()(appeals(), post(await signedAppeal(0)), '198.51.100.181');
        expect([ownShare.status, ownShare.text]).toEqual([429, '{"busy":true}']);
        const campaignLine = logs.text();

        await db.query('DELETE FROM day_counts');
        await db.query('INSERT INTO day_counts (day, name, count) VALUES ($1::date, $2, $3)', [day, APPEALS_DAY_COUNTER, APPEALS_DAY_MAX]);
        const everyCampaign = await campaignApp()(appeals(), post(await signedAppeal(1)), '198.51.100.182');
        expect([everyCampaign.status, everyCampaign.text]).toEqual([429, '{"busy":true}']);
        const dayLine = logs.text().slice(campaignLine.length);

        expect(campaignLine).toContain("this campaign's appeals for today are used");
        expect(campaignLine).not.toContain('across every campaign');
        expect(dayLine).toContain("today's appeals across every campaign are used");
        expect(dayLine).not.toContain("this campaign's appeals");
      } finally {
        logs.restore();
      }
    });
  });

  it('C7, C8: an appeal signature never works as an ask, an ask signature never works as an appeal', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    const appealSigned = await signedAppeal(0);
    const asAsk = await send(asks(), post({ wallet: appealSigned.wallet, signedAt: appealSigned.signedAt, signature: appealSigned.signature }), '198.51.100.150');
    expect([asAsk.status, JSON.parse(asAsk.text)]).toEqual([400, { error: 'the signature does not match this ask' }]);
    const askSigned = await signedAsk(0);
    const asAppeal = await send(appeals(), post({ ...askSigned, text: APPEAL_TEXT }), '198.51.100.151');
    expect([asAppeal.status, JSON.parse(asAppeal.text)]).toEqual([400, { error: 'the signature does not match this appeal' }]);
    // The same signature over other text is refused too: the server hashes the text it was sent (C8).
    const otherText = await send(appeals(), post({ ...appealSigned, text: 'A different line.' }), '198.51.100.152');
    expect([otherText.status, JSON.parse(otherText.text)]).toEqual([400, { error: 'the signature does not match this appeal' }]);
    expect(await db.query('SELECT wallet FROM appeals')).toEqual([]);
  });

  it('C42: appeals share the asks\' minute, and a limiter or store that cannot be read refuses with 503 and writes nothing', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    for (let index = 0; index < ASK_CLIENT_MAX_PER_MINUTE; index += 1) {
      expect((await send(asks(), post('not json'), '198.51.100.160')).status).toBe(400);
    }
    const shared = await send(appeals(), post(await signedAppeal(0)), '198.51.100.160');
    expect([shared.status, shared.text]).toEqual([429, '{"busy":true}']);

    const logs = captureLogs();
    const down: Db = { query: async () => Promise.reject(storeDown()), transaction: async () => Promise.reject(storeDown()), close: async () => undefined };
    let transactions = 0;
    const failingAfter = (allowed: number): Db => ({
      query: (text, params) => db.query(text, params),
      transaction: async <T>(fn: (tx: Queryable) => Promise<T>) => {
        transactions += 1;
        if (transactions > allowed) throw storeDown();
        return db.transaction(fn);
      },
      close: async () => undefined,
    });
    const replies = [await campaignApp({ db: down })(appeals(), post(await signedAppeal(0)), '198.51.100.161')];
    for (const allowed of [0, 1, 2]) {
      transactions = 0;
      replies.push(await campaignApp({ db: failingAfter(allowed) })(appeals(), post(await signedAppeal(0)), `198.51.100.${162 + allowed}`));
    }
    logs.restore();
    for (const reply of replies) expect([reply.status, reply.text]).toEqual([503, '{"busy":true}']);
    expect(await db.query('SELECT wallet FROM appeals')).toEqual([]);
    expectNoDatabaseUrl(logs.text());
  });

  it('C40: no answer from any campaign route, and no log line, holds an appeal\'s text, hash, signature or owner note', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const logs = captureLogs();
    const send = campaignApp();
    const filed = await signedAppeal(0, { text: 'Only the owner may read this line.' });
    expect((await send(appeals(), post(filed), '198.51.100.170')).status).toBe(202);
    expect(await takeAppeal(db, NOW, 300, 6)).toMatchObject({ wallet: walletOf(0) });
    expect(await recordAppealCheck(db, { campaignId: CAMPAIGN, wallet: walletOf(0) }, { evalId: 'eval_7', route: 'review', note: 'Worth a second look.', creditsCharged: 2 }, NOW)).toBe(true);
    const ownerNote = 'Owner note that stays private.';
    expect(await settleAppeal(db, { campaignId: CAMPAIGN, wallet: walletOf(0), outcome: 'upheld', newAction: null, ownerNote }, NOW)).toEqual({ slot: null });
    const replies = [
      await send(appeals(), post(filed), '198.51.100.171'),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`),
      await send(`${asks()}/${walletOf(0)}`),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/lists/1`),
    ];
    logs.restore();
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 200, 404]);
    const hidden = [filed.text, appealTextHash(filed.text), filed.signature.slice(2), ownerNote];
    for (const text of [...replies.map((reply) => reply.text), logs.text()]) {
      for (const secret of hidden) expect(text).not.toContain(secret);
    }
    expect(JSON.parse(replies[0]?.text ?? '{}')).toMatchObject({ exists: true, appeal: { outcome: 'upheld', reppoNote: 'Worth a second look.' } });
  });


  it('C42: past 600 chain reads a minute a ticket goes out without claimed and claimable, and amounts are kept 15 seconds', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    await publish([{ index: 0, action: 'full' }]);
    let reads = 0;
    const reader: VaultReader = {
      ...NO_CODE,
      claimed: async () => {
        reads += 1;
        return 0n;
      },
      claimable: async (_vault, _account, amount) => {
        reads += 1;
        return amount;
      },
    };
    let clock = NOW;
    const send = campaignApp({ vault: () => reader, now: () => clock });
    const ticket = async () => AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text)).ticket;
    // Stands in for the tickets every caller read in the last minute, two chain reads each.
    await db.query(
      `INSERT INTO rate_events (bucket, client, at)
       SELECT 'campaign-chain-reads', 'all', $1::timestamptz FROM generate_series(1, $2::int)`,
      [NOW.toISOString(), CAMPAIGN_CHAIN_READS_PER_MINUTE / 2],
    );
    expect(Object.keys((await ticket()) ?? {}).sort()).toEqual(['cumulativeAmount', 'proof', 'root']);
    expect(reads).toBe(0);
    clock = new Date(NOW.getTime() + 61_000);
    expect(await ticket()).toMatchObject({ claimed: '0', claimable: '1000000' });
    expect(reads).toBe(2);
    clock = new Date(NOW.getTime() + 61_000 + 14_999);
    expect(await ticket()).toMatchObject({ claimed: '0', claimable: '1000000' });
    expect(reads).toBe(2);
    clock = new Date(NOW.getTime() + 61_000 + 15_000);
    expect(await ticket()).toMatchObject({ claimed: '0', claimable: '1000000' });
    expect(reads).toBe(4);
  });

  it('C1: the caches never serve one wallet, vault or version what was read for another', async () => {
    const otherVault = parseAddress('0x00000000000000000000000000000000000b0b0b');
    await createCampaign(db, terms());
    await createCampaign(db, terms({ id: 'twin', vault: otherVault }));
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    expect(await decided(1, 'partial')).toEqual({ slot: 2 });
    expect(await decided(0, 'full', undefined, 'twin')).toEqual({ slot: 1 });
    const first = await publish([
      { index: 0, action: 'full' },
      { index: 1, action: 'partial' },
    ]);
    const twin = await publish([{ index: 0, action: 'full' }], true, 'twin', otherVault);
    const lastByte = (account: string) => BigInt(`0x${account.slice(-2)}`);
    const reader: VaultReader = {
      ...NO_CODE,
      claimed: async (vault, account) => (vault === otherVault ? 7n : 0n) + lastByte(account),
      claimable: async (vault, _account, amount) => amount - (vault === otherVault ? 1n : 0n),
    };
    const send = campaignApp({ vault: () => reader });
    const ticketOf = async (path: string) => AskView.parse(JSON.parse((await send(path)).text)).ticket;
    const proves = (root: string, vault: string, wallet: string, amount: bigint, proof: string[] | undefined) =>
      StandardMerkleTree.verify(root, LEAF_TYPES, leafValues(CHAIN, vault, wallet, amount), proof ?? []);

    const mine = await ticketOf(`${asks()}/${walletOf(0)}`);
    const theirs = await ticketOf(`${asks()}/${walletOf(1).toLowerCase()}`);
    expect(mine).toMatchObject({ cumulativeAmount: '1000000', root: first.root, claimed: String(lastByte(walletOf(0))), claimable: '1000000' });
    expect(theirs).toMatchObject({ cumulativeAmount: '500000', root: first.root, claimed: String(lastByte(walletOf(1))), claimable: '500000' });
    expect(proves(first.root, VAULT, walletOf(0), 1_000_000n, mine?.proof)).toBe(true);
    expect(proves(first.root, VAULT, walletOf(1), 500_000n, theirs?.proof)).toBe(true);
    expect(proves(first.root, VAULT, walletOf(1), 500_000n, mine?.proof)).toBe(false);

    const elsewhere = await ticketOf(`${asks('twin')}/${walletOf(0)}`);
    expect(elsewhere).toMatchObject({ root: twin.root, claimed: String(7n + lastByte(walletOf(0))), claimable: '999999' });
    expect(proves(twin.root, otherVault, walletOf(0), 1_000_000n, elsewhere?.proof)).toBe(true);
    expect(await ticketOf(`${asks()}/${walletOf(0)}`)).toEqual(mine);

    // A newer active version is a new key: its own amount, root and vault read, well inside the 15 seconds.
    const second = await publish([
      { index: 0, action: 'partial' },
      { index: 1, action: 'full' },
    ]);
    const moved = await ticketOf(`${asks()}/${walletOf(0)}`);
    expect(moved).toMatchObject({ cumulativeAmount: '500000', root: second.root, claimable: '500000' });
    expect(proves(second.root, VAULT, walletOf(0), 500_000n, moved?.proof)).toBe(true);
  });

  it('C32: the ticket proves against the active root, a version not yet active gives none, and a list is served byte for byte', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    expect(await decided(1, 'partial')).toEqual({ slot: 2 });
    expect(await decided(2, 'full')).toEqual({ slot: 3 });
    const first = await publish([
      { index: 0, action: 'full' },
      { index: 1, action: 'partial' },
    ]);
    const second = await publish(
      [
        { index: 0, action: 'full' },
        { index: 1, action: 'partial' },
        { index: 2, action: 'full' },
      ],
      false,
    );
    const reader: VaultReader = { ...NO_CODE, claimed: async () => 0n, claimable: async (_vault, _account, amount) => amount };
    const send = campaignApp({ vault: (chainId) => (chainId === CHAIN ? reader : null) });

    for (const [index, amount] of [
      [0, 1_000_000n],
      [1, 500_000n],
    ] as const) {
      const reply = await send(`${asks()}/${walletOf(index).toLowerCase()}`);
      const view = AskView.parse(JSON.parse(reply.text));
      expect(view.ticket).toMatchObject({ root: first.root, cumulativeAmount: amount.toString(), claimed: '0', claimable: amount.toString() });
      const leaf = leafValues(CHAIN, VAULT, walletOf(index), amount);
      expect(StandardMerkleTree.verify(first.root, LEAF_TYPES, leaf, view.ticket?.proof ?? [])).toBe(true);
      expect(StandardMerkleTree.verify(first.root, LEAF_TYPES, leafValues(CHAIN, VAULT, walletOf(index), amount + 1n), view.ticket?.proof ?? [])).toBe(
        false,
      );
    }
    const posted = AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(2)}`)).text));
    expect(posted.ask.slot).toBe(3);
    expect(posted.ticket).toBeUndefined();

    const unread = AskView.parse(JSON.parse((await campaignApp({ vault: () => null })(`${asks()}/${walletOf(0)}`)).text));
    expect(Object.keys(unread.ticket ?? {}).sort()).toEqual(['cumulativeAmount', 'proof', 'root']);
    const failing = campaignApp({ vault: () => ({ ...NO_CODE, claimed: async () => Promise.reject(new Error('rpc down')), claimable: async () => 1n }) });
    const logs = captureLogs();
    const failed = AskView.parse(JSON.parse((await failing(`${asks()}/${walletOf(0)}`)).text));
    logs.restore();
    expect(Object.keys(failed.ticket ?? {}).sort()).toEqual(['cumulativeAmount', 'proof', 'root']);

    for (const list of [first, second]) {
      const reply = await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/lists/${list.version}`);
      expect([reply.status, reply.type, reply.text]).toEqual([200, 'application/json', list.text]);
    }
    for (const missing of ['3', '0', 'abc', '1.0', '99999999999']) {
      const reply = await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/lists/${missing}`);
      expect([reply.status, reply.text]).toEqual([404, '{"error":"no such list version"}']);
    }
  });

  it('C34: the ask answer and its board row say which chain was screened, and an older ask stored without one says Ethereum', async () => {
    await createCampaign(db, terms());
    await db.query(
      `INSERT INTO asks (campaign_id, wallet, signed_at, signature, asked_at, status, attempts)
       VALUES ($1, $2, $3::bigint, $4, $5::timestamptz, 'queued', 0)`,
      [CAMPAIGN, walletOf(0), String(NOW_SECONDS), (await signedAsk(0)).signature, NOW.toISOString()],
    );
    expect(await takeAsk(db, NOW, 60, 3)).not.toBeNull();
    expect(await decideAsk(db, { ...HOLD, wallet: walletOf(0), facts: { ...HOLD.facts, chain: 'base' } }, NOW)).toEqual({ slot: null });
    expect(await decided(1, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    const view = AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text));
    expect(view.ask.facts?.chain).toBe('base');
    const page = BoardPage.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)).text));
    expect(new Map(page.asks.map((one) => [one.wallet, one.facts?.chain]))).toEqual(
      new Map([
        [walletOf(0), 'base'],
        [walletOf(1), 'ethereum'],
      ]),
    );
    await db.query("UPDATE asks SET facts = facts - 'chain' WHERE wallet = $1", [walletOf(0)]);
    const older = await send(`${asks()}/${walletOf(0)}`);
    expect(older.status).toBe(200);
    expect(AskView.parse(JSON.parse(older.text)).ask.facts?.chain).toBe('ethereum');
  });

  it('C34: the facts shape takes exactly its keys: an unknown key, a missing chain or an unknown chain is refused', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    const view = AskView.parse(JSON.parse((await send(`${asks()}/${walletOf(0)}`)).text));
    const facts = view.ask.facts as NonNullable<typeof view.ask.facts>;
    const { chain: _chain, ...withoutChain } = facts;
    const refused: unknown[] = [{ ...facts, extra: 1 }, withoutChain, { ...facts, chain: 'solana' }, { ...facts, chain: 'Base' }];
    for (const bad of refused) expect(AskView.safeParse({ ...view, ask: { ...view.ask, facts: bad } }).success).toBe(false);
    expect(AskView.safeParse({ ...view, ask: { ...view.ask, facts: { ...facts, chain: 'base' } } }).success).toBe(true);
  });

  it('the board names each wallet the vault has paid, with the total and the claim, and no wallet whose claim is not confirmed', async () => {
    await createCampaign(db, terms());
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    expect(await decided(1, 'full')).toEqual({ slot: 2 });
    expect(await decided(2, 'hold')).toEqual({ slot: null });
    const send = campaignApp();
    const before = BoardPage.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)).text));
    expect(before.asks).toHaveLength(3);
    expect(before.payouts).toEqual([]);

    const { version } = await publish([
      { index: 0, action: 'full' },
      { index: 1, action: 'full' },
    ]);
    const owed = [0, 1].map((index) => ({ wallet: walletOf(index), amount: '1000000' }));
    expect(await queueRelays(db, CAMPAIGN, version, owed, NOW)).toBe(2);
    expect(await takeRelay(db, NOW, 60)).not.toBeNull();
    expect(await takeRelay(db, NOW, 60)).not.toBeNull();
    const claim = `0x${'c3'.repeat(32)}`;
    const key = (index: number) => ({ campaignId: CAMPAIGN, wallet: walletOf(index), version });
    expect(await markRelay(db, key(0), { status: 'confirmed', tx: claim }, NOW)).toBe('confirmed');
    // Wallet 1's claim was sent and is not confirmed, so the board does not call it paid.
    expect(await markRelay(db, key(1), { status: 'sent', tx: HASH }, NOW)).toBe('sent');

    const page = BoardPage.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)).text));
    expect(page.asks).toHaveLength(3);
    expect(page.payouts).toEqual([{ wallet: walletOf(0), amount: '1000000', transaction: claim }]);

    // C34: an entry that is not exactly a wallet, an amount and a lowercase hash fails the answer's own shape.
    const good = page.payouts[0];
    const refused: unknown[] = [
      { ...good, amount: '1.5' },
      { ...good, transaction: claim.toUpperCase() },
      { ...good, wallet: walletOf(0).toLowerCase() },
      { ...good, extra: 1 },
    ];
    for (const bad of refused) expect(BoardPage.safeParse({ asks: page.asks, payouts: [bad] }).success).toBe(false);
    expect(BoardPage.safeParse({ asks: page.asks }).success).toBe(false);
  });

  it('C33: a reason with markup cannot be stored, and the board returns reasons unchanged as strings', async () => {
    await createCampaign(db, terms());
    await expect(decided(0, 'hold', 'Held: <b>bold</b>')).rejects.toThrow(StoreError);
    const reason = 'Funded by "Binance 14" & swept twice; café 🙂 \\ it\'s 100% plain.';
    expect(await decided(1, 'hold', reason)).toEqual({ slot: null });
    const send = campaignApp();
    const page = BoardPage.parse(JSON.parse((await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)).text));
    expect(page.asks.map((ask) => ask.reason)).toEqual([reason]);
    expect(typeof page.asks[0]?.reason).toBe('string');
    const earlier = await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board?before=${NOW.toISOString()}`);
    expect(BoardPage.parse(JSON.parse(earlier.text))).toEqual({ asks: [], payouts: [] });
    const badTime = await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board?before=yesterday`);
    expect(badTime.status).toBe(400);
  });

  it('C34: walking the board page by page returns every ask exactly once, a page running on through a tie still in shape', async () => {
    await createCampaign(db, terms());
    // 48 asks at their own instants, then 5 decided together across the 50th place, then 2 older ones.
    const times = [...Array.from({ length: 48 }, (_, n) => 1_000 - n), 500, 500, 500, 500, 500, 400, 300];
    const wallets = times.map((_, n) => parseAddress(`0x${(0xbeef0000 + n).toString(16).padStart(40, '0')}`));
    for (const [n, seconds] of times.entries()) {
      await db.query(
        `INSERT INTO asks (campaign_id, wallet, signed_at, signature, asked_at, status, attempts)
         VALUES ($1, $2, $3::bigint, $4, $5::timestamptz, 'queued', 0)`,
        [CAMPAIGN, wallets[n], String(NOW_SECONDS), `0x${'ab'.repeat(65)}`, NOW.toISOString()],
      );
      expect(await takeAsk(db, NOW, 60, 3)).toMatchObject({ wallet: wallets[n] });
      const at = new Date(NOW.getTime() + seconds * 1000);
      const result = await decideAsk(
        db,
        {
          campaignId: CAMPAIGN,
          wallet: wallets[n] as string,
          action: 'hold',
          shareBps: 0,
          rule: 'A9',
          reason: 'Held while the funder is checked.',
          citedTxs: [],
          notChecked: [],
          facts: { ageDays: 3, txCount: 1, accountType: 'eoa', funder: null, burstWallets: null, groupSize: null, missing: [] },
          servRequestId: null,
        },
        at,
      );
      expect(result).toEqual({ slot: null });
    }
    const send = campaignApp();
    const pages: string[][] = [];
    let path = `${CAMPAIGNS_PATH}/${CAMPAIGN}/board`;
    for (let page = 0; page < 10; page += 1) {
      const reply = await send(path);
      expect(reply.status, reply.text).toBe(200);
      const parsed = BoardPage.safeParse(JSON.parse(reply.text));
      expect(parsed.success).toBe(true);
      const asks = parsed.success ? parsed.data.asks : [];
      if (asks.length === 0) break;
      pages.push(asks.map((ask) => ask.wallet));
      path = `${CAMPAIGNS_PATH}/${CAMPAIGN}/board?before=${asks.at(-1)?.decidedAt}`;
    }
    expect(pages.map((page) => page.length)).toEqual([53, 2]);
    const walked = pages.flat();
    expect(walked).toHaveLength(wallets.length);
    expect(new Set(walked)).toEqual(new Set(wallets));
  });

  it('an ask to a closed campaign is 409 closed, and every route for an unknown id is the same 404', async () => {
    await createCampaign(db, terms({ status: 'closed' }));
    const send = campaignApp();
    const closed = await send(asks(), post(await signedAsk(0)));
    expect([closed.status, closed.text]).toEqual([409, '{"closed":true}']);
    expect(await rows('asks')).toBe(0);

    const strange = encodeURIComponent("'; drop table asks; --");
    const replies = [
      await send(`${CAMPAIGNS_PATH}/nope`),
      await send(`${CAMPAIGNS_PATH}/${strange}`),
      await send(`${CAMPAIGNS_PATH}/nope/board?before=not-a-time`),
      await send(asks('nope'), post('not json')),
      await send(asks('nope'), post(await signedAsk(1))),
      await send(asks('nope'), post({ wallet: 'x'.repeat(5_000) })),
      await send(`${asks('nope')}/not-an-address`),
      await send(`${asks('nope')}/${walletOf(1)}`),
      await send(`${CAMPAIGNS_PATH}/nope/lists/abc`),
      await send(`${CAMPAIGNS_PATH}/${'x'.repeat(300)}/lists/1`),
    ];
    for (const reply of replies) expect([reply.status, reply.text]).toEqual([404, NO_CAMPAIGN]);
  });

  it('fail closed: a store that throws gives 503 busy on every campaign route and writes nothing', async () => {
    await createCampaign(db, terms());
    const logs = captureLogs();
    const down: Db = {
      query: async () => Promise.reject(storeDown()),
      transaction: async () => Promise.reject(storeDown()),
      close: async () => undefined,
    };
    const send = campaignApp({ db: down });
    const replies = [
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`),
      await send(asks(), post(await signedAsk(0))),
      await send(`${asks()}/${walletOf(0)}`),
      await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/lists/1`),
    ];
    for (const reply of replies) expect([reply.status, reply.text]).toEqual([503, '{"busy":true}']);

    // Reads work, the minute, the hour and the door-read count pass, and the fourth transaction, the ask itself, fails:
    // still 503, and no ask is written.
    let transactions = 0;
    const writesFail: Db = {
      query: (text, params) => db.query(text, params),
      transaction: async <T>(fn: (tx: Queryable) => Promise<T>) => {
        transactions += 1;
        if (transactions >= 4) throw storeDown();
        return db.transaction(fn);
      },
      close: async () => undefined,
    };
    const late = await campaignApp({ db: writesFail })(asks(), post(await signedAsk(1)));
    expect([late.status, late.text]).toEqual([503, '{"busy":true}']);
    expect(transactions).toBe(4);
    expect(await rows('asks')).toBe(0);
    expectNoDatabaseUrl(logs.text());
    logs.restore();
  });

  it('C34, C40: every answer parses as its strict shape with no extra key, and no answer holds a stored signature', async () => {
    await createCampaign(db, terms());
    await createCampaign(db, terms({ id: 'shut', status: 'closed' }));
    await createCampaign(db, terms({ id: 'one', maxSlots: 1 }));
    expect(await decided(11, 'full', undefined, 'one')).toEqual({ slot: 1 });
    expect(await decided(0, 'full')).toEqual({ slot: 1 });
    await publish([{ index: 0, action: 'full' }]);
    const send = campaignApp({ vault: () => ({ ...NO_CODE, claimed: async () => 0n, claimable: async () => 1_000_000n }) });
    const logs = captureLogs();
    const checked: [z.ZodType, Reply][] = [
      [CampaignView, await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}`)],
      [ErrorBody, await send(`${CAMPAIGNS_PATH}/missing`)],
      [BoardPage, await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board`)],
      [ErrorBody, await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/board?before=soon`)],
      [QueuedBody, await send(asks(), post(await signedAsk(1)), '192.0.2.21')],
      [ExistsBody, await send(asks(), post(await signedAsk(1)), '192.0.2.22')],
      [ErrorBody, await send(asks(), post(await signedAsk(2, { signedAt: NOW_SECONDS + 3_600 })), '192.0.2.23')],
      [ErrorBody, await send(asks(), post({ ...(await signedAsk(2)), extra: true }), '192.0.2.24')],
      [ErrorBody, await send(asks(), post({ wallet: walletOf(2), signedAt: NOW_SECONDS, signature: 'x'.repeat(2_000) }), '192.0.2.25')],
      [ClosedBody, await send(asks('shut'), post(await signedAsk(3, { campaignId: 'shut' })), '192.0.2.26')],
      [FullBody, await send(asks('one'), post(await signedAsk(5, { campaignId: 'one' })), '192.0.2.28')],
      [AskView, await send(`${asks()}/${walletOf(0)}`)],
      [AskView, await send(`${asks()}/${walletOf(1)}`)],
      [ErrorBody, await send(`${asks()}/${walletOf(9)}`)],
      [ErrorBody, await send(`${asks()}/0x1234`)],
      [ErrorBody, await send(`${CAMPAIGNS_PATH}/${CAMPAIGN}/lists/7`)],
      [BusyBody, await campaignApp({ db: { query: async () => Promise.reject(storeDown()), transaction: async () => Promise.reject(storeDown()), close: async () => undefined } })(`${CAMPAIGNS_PATH}/${CAMPAIGN}`)],
      [NeverUsedBody, await campaignApp({ isContract: accounts({ sent: async () => 0 }) })(asks(), post(await signedAsk(6)), '192.0.2.29')],
      [BusyBody, await campaignApp({ isContract: accounts({ balance: async () => -1n }) })(asks(), post(await signedAsk(7)), '192.0.2.30')],
    ];
    for (let index = 0; index <= ASK_CLIENT_MAX_PER_MINUTE; index += 1) {
      const reply = await send(asks(), post(UNSIGNED), '192.0.2.27');
      if (index === ASK_CLIENT_MAX_PER_MINUTE) checked.push([BusyBody, reply]);
    }
    logs.restore();
    expect(checked.map(([, reply]) => reply.status)).toEqual([
      200, 404, 200, 400, 202, 200, 400, 400, 413, 409, 409, 200, 200, 404, 400, 404, 503, 200, 503, 429,
    ]);
    for (const [shape, reply] of checked) {
      expect(reply.type).toContain('application/json');
      expect(shape.safeParse(JSON.parse(reply.text)).success, reply.text).toBe(true);
    }
    expect(NeverUsedBody.safeParse({ neverUsed: true, wallet: walletOf(6) }).success).toBe(false);
    expect(NeverUsedBody.safeParse({ neverUsed: false }).success).toBe(false);
    const ticketed = AskView.parse(JSON.parse((checked[11] as [z.ZodType, Reply])[1].text));
    expect(ticketed.ticket).toMatchObject({ claimed: '0', claimable: '1000000' });

    const signatures = (await db.query<{ signature: string }>('SELECT signature FROM asks')).map((row) => row.signature);
    expect(signatures.length).toBeGreaterThanOrEqual(2);
    const everything = seen.join('\n').toLowerCase();
    for (const signature of signatures) expect(everything).not.toContain(signature.slice(2).toLowerCase());
    for (const text of seen) expect(text).not.toMatch(/"(signature|signedAt|leaseUntil|lease_until|attempts|client)"/);
  });
});
