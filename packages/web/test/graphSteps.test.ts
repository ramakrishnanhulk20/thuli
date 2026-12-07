// Covers the step list the site shows against the graph's own record, and the marks each path gives the six steps.
// It does not cover the drawing of the path or of the split diagram; those need a browser. It cannot tell whether the
// graph in the SERV console still matches graph.md: npm run prove:graph is the check for that.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isScreenPath, SCREEN_PATH_NAMES, SCREEN_STEPS, tracePath } from '../lib/graph/steps';

const record = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'rulebook', 'graphs', 'screen', 'graph.md'), 'utf8');
const stepRow = (id: string) => record.split('\n').find((line) => line.startsWith(`| \`${id}\` |`));

describe('SCREEN_STEPS', () => {
  it.each(Object.values(SCREEN_STEPS))('names $id as the graph record does, with what runs it', (step) => {
    const row = stepRow(step.id);
    expect(row).toBeDefined();
    const cells = (row as string).split('|').map((cell) => cell.trim());
    if (step.usesModel) expect(cells[3]?.startsWith(step.runsOn)).toBe(true);
    else expect(cells[3]).toBe('no model');
  });

  it('lists every step the graph record has a row for, and no other', () => {
    const rows = record.split('\n').flatMap((line) => /^\| `([a-z_]+)` \| (?:script|decision|agent) \|/.exec(line)?.[1] ?? []);
    expect(Object.values(SCREEN_STEPS).map((step) => step.id)).toEqual(rows);
  });

  it('names the paths the graph record draws', () => {
    for (const name of SCREEN_PATH_NAMES) expect(record).toContain(`-- ${name} -->`);
  });
});

describe('tracePath', () => {
  const states = (name: (typeof SCREEN_PATH_NAMES)[number]) => Object.fromEntries(tracePath(name).map((item) => [item.step.id, item.state]));

  it('marks only the two code steps as run on the settled path', () => {
    expect(states('settled')).toEqual({
      fixed_checks: 'ran',
      hold_review: 'skipped',
      reward_review: 'skipped',
      weigh_contested: 'skipped',
      write_reason: 'skipped',
      final_checks: 'ran',
    });
  });

  it('marks its own review and the writer as run on a review path, and never claims the weighing step ran', () => {
    expect(states('review_hold')).toEqual({
      fixed_checks: 'ran',
      hold_review: 'ran',
      reward_review: 'skipped',
      weigh_contested: 'unnamed',
      write_reason: 'ran',
      final_checks: 'ran',
    });
    expect(states('review_reward')).toEqual({
      fixed_checks: 'ran',
      hold_review: 'skipped',
      reward_review: 'ran',
      weigh_contested: 'unnamed',
      write_reason: 'ran',
      final_checks: 'ran',
    });
  });

  it('keeps the six steps in graph order with a sentence for each, on every path', () => {
    for (const name of SCREEN_PATH_NAMES) {
      const traced = tracePath(name);
      expect(traced.map((item) => item.step.id)).toEqual(Object.values(SCREEN_STEPS).map((step) => step.id));
      for (const item of traced) expect(item.note.length).toBeGreaterThan(20);
    }
  });
});

describe('isScreenPath', () => {
  it('takes the three path names and nothing else', () => {
    for (const name of SCREEN_PATH_NAMES) expect(isScreenPath(name)).toBe(true);
    for (const other of [null, undefined, '', 'weigh_contested', 'SETTLED', 7]) expect(isScreenPath(other)).toBe(false);
  });
});
