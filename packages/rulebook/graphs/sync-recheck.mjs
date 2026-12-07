// A script step on SERV has no imports, so the appeal graph's first step repeats the screening graph's fixed checks.
// This copies that part across after screen/fixed-checks.mjs changes. packages/core/test/appealGraph.test.ts fails
// while the two differ, so a forgotten run shows up as a red test and never as two rulebooks.
// Usage: npm run graphs:sync
import fs from 'node:fs';

const here = new URL('./', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, here), 'utf8');

function sharedPart(text, endMark, file) {
  const from = text.indexOf('const OUTCOMES');
  const to = text.indexOf(endMark);
  if (from < 0 || to < from) throw new Error(`the shared part of ${file} was not found`);
  return { from, to };
}

const screen = read('screen/fixed-checks.mjs');
const recheck = read('appeal/recheck.mjs');
const source = sharedPart(screen, 'const UNREADABLE_INPUT', 'screen/fixed-checks.mjs');
const target = sharedPart(recheck, 'const DECISION_RULES', 'appeal/recheck.mjs');
const next = recheck.slice(0, target.from) + screen.slice(source.from, source.to) + recheck.slice(target.to);

if (next === recheck) {
  console.log('appeal/recheck.mjs already holds the same fixed checks');
} else {
  fs.writeFileSync(new URL('appeal/recheck.mjs', here), next);
  console.log('appeal/recheck.mjs updated from screen/fixed-checks.mjs');
}
