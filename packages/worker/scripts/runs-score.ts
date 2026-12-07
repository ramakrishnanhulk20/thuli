import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { CURRENT_RULEBOOK, DEFAULT_SETTINGS, Facts, OutcomeSchema, Start, type ReplayRow } from '@thuli/core';
import { AnswerKeyError, loadFarmKey } from '../src/replay/answerKeys.ts';
import { KEYS_DIR, refuseNetwork, REPO_ROOT, UsageError, writeAtomically } from '../src/replay/cliSupport.ts';
import { DecisionRecord, STALE_ROWS } from '../src/replay/decide.ts';
import { STALE_DECISION } from '../src/replay/decisionScore.ts';
import { compareRuns, runsToMarkdown, type RunMeta, type RunRecords } from '../src/replay/runScore.ts';
import { asRulebook } from '../src/replay/versions.ts';
import { isCalendarDate } from '../src/replay/webExport.ts';

// The largest replay file is about 40 MB; a file far past this is not our replay output (C41).
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const USAGE =
  'Usage: npm run runs:score -- --before-date YYYY-MM-DD --before-cents N --after-date YYYY-MM-DD --after-cents N, the day each ROBO run finished and the SERV credit it spent';

const REPLAY_DIR = path.join(REPO_ROOT, 'data', 'replay');
const FEEDBACK_DIR = path.join(REPO_ROOT, 'data', 'feedback');
// The first full run, where every wallet went to a model, and the run on the sharded screening graph.
const BEFORE = { robo: path.join(REPLAY_DIR, 'robo'), hop: path.join(REPLAY_DIR, 'hop') };
const AFTER = { robo: path.join(REPLAY_DIR, 'robo-sharded'), hop: path.join(REPLAY_DIR, 'hop-sharded') };

const RowLine = z.strictObject({
  wallet: z.string().regex(/^0x[0-9a-f]{40}$/),
  start: Start,
  ceiling: OutcomeSchema,
  facts: Facts,
});

interface Arguments {
  before: { date: string; spentCents: number };
  after: { date: string; spentCents: number };
}

function readArguments(): Arguments {
  let values: { 'before-date'?: string; 'before-cents'?: string; 'after-date'?: string; 'after-cents'?: string };
  try {
    values = parseArgs({
      options: {
        'before-date': { type: 'string' },
        'before-cents': { type: 'string' },
        'after-date': { type: 'string' },
        'after-cents': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    throw new UsageError(USAGE);
  }
  const side = (name: 'before' | 'after') => {
    const date = values[`${name}-date`];
    const cents = values[`${name}-cents`];
    if (date === undefined || cents === undefined) throw new UsageError(USAGE);
    if (!isCalendarDate(date)) throw new UsageError(`--${name}-date must be a calendar day written YYYY-MM-DD`);
    if (!/^(0|[1-9][0-9]{0,8})$/.test(cents)) throw new UsageError(`--${name}-cents must be a whole number of cents`);
    return { date, spentCents: Number(cents) };
  };
  return { before: side('before'), after: side('after') };
}

// Read by hand, not through JsonlCache: its constructor can repair a file in place, and stored runs are read only. A bad
// line stops the run, because skipping it would quietly change every number in the table.
function readStored<T>(file: string, schema: z.ZodType<T>): T[] {
  const name = path.relative(REPO_ROOT, file);
  if (!fs.existsSync(file)) throw new UsageError(`${name}: that file does not exist`);
  if (fs.statSync(file).size > MAX_FILE_BYTES) throw new UsageError(`${name}: larger than ${MAX_FILE_BYTES} bytes`);
  const kept: T[] = [];
  fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .forEach((text, index) => {
      if (text === '') return;
      try {
        kept.push(schema.parse(JSON.parse(text)));
      } catch {
        throw new UsageError(`${name}, line ${index + 1}: not a stored record`);
      }
    });
  return kept;
}

/** The later line for a wallet wins, the same way a JsonlCache reload does. */
function readDecisions(file: string): DecisionRecord[] {
  const lines = readStored(file, z.object({ key: z.string(), value: DecisionRecord }));
  return [...new Map(lines.map((line) => [line.key, line.value])).values()];
}

/**
 * One run's stored replies, each checked again under the current rulebook on today's row, so both runs are measured by
 * the same checks and no model is called.
 */
function loadRun(
  dirs: { robo: string; hop: string },
  rows: { robo: Map<string, ReplayRow>; hop: Map<string, ReplayRow> },
  meta: { date: string; spentCents: number },
): { records: RunRecords; meta: RunMeta } {
  const underToday = (file: string, byWallet: Map<string, ReplayRow>) =>
    readDecisions(file).map((record) => {
      const row = byWallet.get(record.wallet);
      if (row === undefined) throw new Error(STALE_ROWS);
      return asRulebook(record, row, DEFAULT_SETTINGS, CURRENT_RULEBOOK);
    });
  const controlFile = path.join(dirs.hop, 'decisions-sample.jsonl');
  const removedFile = path.join(dirs.hop, 'decisions-eliminated.jsonl');
  const records = {
    robo: underToday(path.join(dirs.robo, 'decisions.jsonl'), rows.robo),
    hopControl: underToday(controlFile, rows.hop),
    hopRemoved: underToday(removedFile, rows.hop),
  };
  // decide:hop rewrites a set file when it finishes, so the later of the two is the day the answers were asked.
  const hopDate = new Date(Math.max(fs.statSync(controlFile).mtimeMs, fs.statSync(removedFile).mtimeMs)).toISOString().slice(0, 10);
  return { records, meta: { ...meta, hopDate } };
}

function main(): void {
  const args = readArguments();
  refuseNetwork();

  const roboRows = readStored(path.join(BEFORE.robo, 'rows.jsonl'), RowLine);
  const hopRows = readStored(path.join(BEFORE.hop, 'rows.jsonl'), RowLine);
  const rows = {
    robo: new Map(roboRows.map((row) => [row.wallet, row])),
    hop: new Map(hopRows.map((row) => [row.wallet, row])),
  };
  const comparison = compareRuns(
    loadRun(BEFORE, rows, args.before),
    loadRun(AFTER, rows, args.after),
    roboRows,
    loadFarmKey(path.join(KEYS_DIR, 'robo-farm-claim-wallets-reconstructed.csv')),
  );
  const report = runsToMarkdown(comparison);
  writeAtomically(path.join(FEEDBACK_DIR, 'runs.md'), report);
  writeAtomically(path.join(FEEDBACK_DIR, 'runs.json'), `${JSON.stringify({ schema: 1, rulebook: CURRENT_RULEBOOK, ...comparison }, null, 2)}\n`);
  console.log(report);
}

try {
  main();
} catch (error) {
  if (error instanceof UsageError || error instanceof RangeError || (error instanceof Error && (error.message === STALE_ROWS || error.message === STALE_DECISION))) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof AnswerKeyError) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    // Library errors can quote a URL, so only the error's class name is printed (threat model C40).
    console.error(`runs-score stopped: ${error instanceof Error ? error.name : 'unknown error'}`);
    process.exitCode = 1;
  }
}
