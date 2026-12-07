// Shared by the two graph test files: a seeded source of random wallets and settings, the loader for the script files
// SERV runs, and a reader for the schema files. Seeded, so a failure names a run that fails again the same way.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAddress } from '../src/address.ts';
import { computeCeiling } from '../src/ceiling.ts';
import type { DecisionContext } from '../src/decision.ts';
import { ACCOUNT_TYPES, FACT_NAMES, Facts, FUNDER_KINDS } from '../src/facts.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';
import { computeStart } from '../src/start.ts';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const GRAPHS_DIR = path.join(REPO_ROOT, 'packages', 'rulebook', 'graphs');

/** Loaded by path at run time: the scripts are plain JavaScript pasted into SERV's console, with no types to import. */
export async function script<T>(graph: 'screen' | 'appeal', name: string): Promise<T> {
  const loaded = (await import(/* @vite-ignore */ pathToFileURL(path.join(GRAPHS_DIR, graph, name)).href)) as { default: T };
  return loaded.default;
}

export const FUNDER = parseAddress(`0x${'11'.repeat(20)}`);
export const HASHES = [`0x${'a1'.repeat(32)}`, `0x${'b2'.repeat(32)}`, `0x${'c3'.repeat(32)}`] as const;
export const NOT_FETCHED = `0x${'ee'.repeat(32)}`;
export const FUZZ_RUNS = 20_000;
// Built from its number so no test file holds a long dash itself.
export const LONG_DASH = String.fromCharCode(8212);
export const GOOD_REASON = 'The shared links look like ordinary infrastructure, and the funding burst pattern alone proves nothing.';
export const UNPROVEN_GROUP = { size: 8, sameFunderWithinWindow: null, sweptToSharedCollector: true, authoredEvidence: false, linkedByWallet: false };

export type Rng = () => number;

export function seeded(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const pick = <T>(rng: Rng, list: readonly T[]): T => list[Math.floor(rng() * list.length)] as T;
export const chance = (rng: Rng, share: number): boolean => rng() < share;

// Values sit on and around every threshold the checks compare against, so each rule fires and just misses often.
export function randomSettings(rng: Rng): Settings {
  return {
    ...DEFAULT_SETTINGS,
    minWalletAgeDays: pick(rng, [0, 30, 90]),
    minTxCount: pick(rng, [0, 5, 20]),
    groupMinSize: pick(rng, [2, 5, 10]),
    funderFanoutMin: pick(rng, [2, 10]),
    burstMinWallets: pick(rng, [2, 20]),
    allowPartial: chance(rng, 0.7),
  };
}

/** A shared deposit address always has at least one other claimant here, as the collector writes it. */
export function randomFacts(rng: Rng): Facts {
  const counts = [0, 1, 2, 4, 5, 6, 9, 10, 11, 19, 20, 21, 29, 30, 31, 89, 90, 91, 400, 1_234_567];
  return Facts.parse({
    walletAgeDays: chance(rng, 0.03) ? null : pick(rng, counts),
    txCountAtSnapshot: chance(rng, 0.03) ? null : pick(rng, counts),
    accountType: chance(rng, 0.8) ? pick(rng, ['eoa', 'delegated_eoa'] as const) : pick(rng, ACCOUNT_TYPES),
    firstFunder: chance(rng, 0.15)
      ? null
      : { address: FUNDER, kind: pick(rng, FUNDER_KINDS), fanoutInList: chance(rng, 0.1) ? null : pick(rng, counts), hopsTraced: 0 },
    group: chance(rng, 0.5)
      ? null
      : {
          size: pick(rng, counts),
          sameFunderWithinWindow: chance(rng, 0.3) ? null : pick(rng, counts),
          sweptToSharedCollector: chance(rng, 0.5),
          authoredEvidence: chance(rng, 0.5),
          linkedByWallet: chance(rng, 0.5),
        },
    sharedDepositAddress: chance(rng, 0.8) ? null : { sharedWithClaimants: pick(rng, [1, 2, 3, 40]) },
    fundingBurst: chance(rng, 0.6) ? null : { wallets: pick(rng, counts) },
    claimPaidToOtherAddress: chance(rng, 0.03) ? null : chance(rng, 0.08),
    evidenceTxs: HASHES.slice(0, Math.floor(rng() * 4)),
    missing: chance(rng, 0.92) ? [] : FACT_NAMES.filter(() => chance(rng, 0.3)),
  });
}

/** One ordinary wallet: old, active, funded by an exchange, with nothing linking it to anyone. */
export function facts(overrides: Partial<Facts> = {}): Facts {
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

/** The live route's own context, word for word (decideWallet): no tool transactions and no paid lookups. */
export function contextFor(wallet: Facts, settings: Settings): DecisionContext {
  const start = computeStart(wallet, settings);
  return { facts: wallet, settings, ceiling: computeCeiling(wallet, settings).ceiling, start, toolTxs: [], paidHopsMade: 0 };
}

export type Schema = {
  type?: string | string[];
  enum?: string[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
};

export const readSchema = (graph: 'screen' | 'appeal', name: string): Schema =>
  JSON.parse(readFileSync(path.join(GRAPHS_DIR, graph, name), 'utf8')) as Schema;

/** True when the value fits the schema, for the few schema words these files use, read the way a strict schema reads them. */
export function fits(value: unknown, schema: Schema): boolean {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (value === null) return types.includes('null');
  if (Array.isArray(value)) return types.includes('array') && value.every((item) => fits(item, schema.items ?? {}));
  if (typeof value === 'object') {
    const properties = schema.properties ?? {};
    const keys = Object.keys(value);
    return (
      types.includes('object') &&
      keys.every((key) => key in properties) &&
      (schema.required ?? []).every((key) => keys.includes(key)) &&
      keys.every((key) => fits((value as Record<string, unknown>)[key], properties[key] as Schema))
    );
  }
  if (typeof value === 'number') return types.includes('integer') && Number.isInteger(value);
  if (typeof value === 'boolean') return types.includes('boolean');
  return typeof value === 'string' && types.includes('string') && (schema.enum === undefined || schema.enum.includes(value));
}

/** SERV's rules for a pinned schema: every object closed, every property required, absence written as null. */
export function strict(schema: Schema): boolean {
  if (schema.properties !== undefined) {
    const keys = Object.keys(schema.properties);
    if (schema.additionalProperties !== false || [...(schema.required ?? [])].sort().join() !== [...keys].sort().join()) return false;
    return keys.every((key) => strict((schema.properties as Record<string, Schema>)[key] as Schema));
  }
  return schema.items === undefined || strict(schema.items);
}
