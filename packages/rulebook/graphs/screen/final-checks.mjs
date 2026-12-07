// The last step of the SERV graph "thuli-screen": the output checks, run as code. It turns the fixed-check result
// and, on a reviewed wallet, the review's chosen action and written reason into the graph's answer, or refuses.
// It never repairs model text: a reason that fails a check is refused whole, because a repaired reply is no longer
// the one the model gave. Thuli runs its own validateDecision on whatever comes out (C13); the test in
// packages/core/test/screenGraph.test.ts proves an answer this step lets through is one Thuli accepts unchanged.

const OUTCOMES = ['full', 'partial', 'hold', 'exclude'];
const FIXED_RULES = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'];
const VERDICTS = ['ordinary_user', 'likely_farm', 'unclear'];
const PATHS = ['settled', 'review_hold', 'review_reward'];
const MAX_REASON_CHARS = 280;
const FORBIDDEN_IN_REASON = ['http', 'www.', '<', '>', ']('];
// Narrower than Thuli's own rule, which allows any script without control or invisible characters. Keyboard
// characters only is one range a sandbox of any JavaScript version checks the same way, and it can only refuse more.
const KEYBOARD_ONLY = /^[\x20-\x7e]+$/;
const TX_HASH = /^0x[0-9a-f]{64}$/;
const PREFIXED_RUN = /0[xX][0-9a-fA-F]+/g;
const BARE_RUN = /[0-9a-fA-F]{16,}/g;
const FULL_HASH = /^0[xX][0-9a-fA-F]{64}$/;
const HEX_LETTER = /[a-fA-F]/;
const RULE_CODE = /\b(?:A[1-9]|B[12])\b/g;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
const moreGenerous = (a, b) => OUTCOMES.indexOf(a) < OUTCOMES.indexOf(b);

function usable(checks) {
  return (
    isObject(checks) &&
    (checks.input_ok === true || checks.input_ok === false) &&
    isText(checks.record_check) &&
    OUTCOMES.includes(checks.start_outcome) &&
    FIXED_RULES.includes(checks.start_rule) &&
    OUTCOMES.includes(checks.ceiling) &&
    PATHS.includes(checks.path) &&
    Array.isArray(checks.allowed_actions) &&
    checks.allowed_actions.every((action) => OUTCOMES.includes(action)) &&
    isObject(checks.draft) &&
    VERDICTS.includes(checks.draft.verdict) &&
    isText(checks.draft.reason) &&
    Array.isArray(checks.draft.cited_tx_hashes)
  );
}

// The same reading of a text for hashes as reasonHashes in packages/core: every 0x run must be a full transaction
// hash, and a bare run of 16 or more hex characters with a letter in it is a hash written without its 0x.
function hashesNamed(text) {
  const hashes = [];
  for (const run of text.match(PREFIXED_RUN) || []) {
    if (!FULL_HASH.test(run)) return null;
    const hash = `0x${run.slice(2).toLowerCase()}`;
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  const bare = text.replace(PREFIXED_RUN, ' ').match(BARE_RUN) || [];
  return bare.some((run) => HEX_LETTER.test(run)) ? null : hashes;
}

// A review step answers with the name of the outcome it chose; the weighing step answers with the action itself.
// Either way the action is read here, by code, and a name this list does not hold is no action at all.
const ACTION_FOR_CASE = { keep_hold: 'hold', raise_partial: 'partial', raise_full: 'full', hold_for_links: 'hold' };

// The graph hands over review_case as { hold, reward }: the word from each review step, null for the one that did
// not run. Only the step on this wallet's path may speak. A word from the other step means the run did not follow
// the path the fixed checks set, so it is no answer.
function reviewWord(input, checks) {
  const given = input.review_case;
  if (!isObject(given)) return null;
  const [mine, other] = checks.path === 'review_hold' ? [given.hold, given.reward] : [given.reward, given.hold];
  return isText(mine) && (other === null || other === undefined) ? mine : null;
}

// A decision step picks its route and names its outcome in two separate answers, so the two can disagree. When the
// weighing step ran, its action is the one that was reasoned out, and it wins over the name.
function chosenAction(input, checks) {
  if (OUTCOMES.includes(input.chosen_action)) return input.chosen_action;
  const word = reviewWord(input, checks);
  if (word === 'keep_reward') return checks.start_outcome;
  return word !== null && Object.prototype.hasOwnProperty.call(ACTION_FOR_CASE, word) ? ACTION_FOR_CASE[word] : null;
}

// The rule is never taken from a model. It follows from how the action moved the fixed-check start.
function ruleFor(checks, action) {
  if (action === checks.start_outcome) return checks.start_rule;
  if (checks.path === 'review_hold' && (action === 'full' || action === 'partial')) return 'B2';
  if (checks.path === 'review_reward' && action === 'hold') return 'B1';
  return null;
}

function refusal(checks, refused) {
  const known = usable(checks);
  return {
    verdict: 'unclear',
    action: 'hold',
    rule: known ? checks.start_rule : 'A1',
    reason: '',
    cited_tx_hashes: [],
    start_outcome: known ? checks.start_outcome : 'hold',
    start_rule: known ? checks.start_rule : 'A1',
    ceiling: known ? checks.ceiling : 'hold',
    path: known ? checks.path : 'settled',
    record_check: known ? checks.record_check : '',
    refused,
  };
}

function checked(checks, evidence, action, rule, verdict, reason, cited) {
  if (!VERDICTS.includes(verdict)) return refusal(checks, 'bad_verdict');
  if (!isText(reason) || reason.trim() === '') return refusal(checks, 'reason_missing');
  if (reason.length > MAX_REASON_CHARS) return refusal(checks, 'reason_too_long');
  const lowered = reason.toLowerCase();
  if (!KEYBOARD_ONLY.test(reason) || FORBIDDEN_IN_REASON.some((token) => lowered.includes(token))) {
    return refusal(checks, 'reason_not_plain');
  }
  const named = hashesNamed(reason);
  if (named === null) return refusal(checks, 'reason_bad_hash');
  if (!Array.isArray(cited) || !cited.every(isText)) return refusal(checks, 'bad_citation');
  const listed = cited.map((hash) => hash.toLowerCase());
  if (!listed.every((hash) => TX_HASH.test(hash))) return refusal(checks, 'bad_citation');
  const all = [];
  for (const hash of [...listed, ...named]) if (!all.includes(hash)) all.push(hash);
  if (!all.every((hash) => evidence.includes(hash))) return refusal(checks, 'hash_not_in_record');
  const rulesNamed = reason.match(RULE_CODE) || [];
  if (rulesNamed.length > 0 && !rulesNamed.includes(rule)) return refusal(checks, 'reason_names_other_rule');
  return {
    verdict,
    action,
    rule,
    reason,
    cited_tx_hashes: all,
    start_outcome: checks.start_outcome,
    start_rule: checks.start_rule,
    ceiling: checks.ceiling,
    path: checks.path,
    record_check: checks.record_check,
    refused: null,
  };
}

export default function finalChecks(input) {
  const checks = isObject(input) ? input.checks : null;
  if (!usable(checks)) return refusal(null, 'bad_checks');
  if (!checks.input_ok) return refusal(checks, 'bad_input');
  if (!Array.isArray(input.evidence_tx_hashes) || !input.evidence_tx_hashes.every(isText)) return refusal(checks, 'bad_checks');
  const evidence = input.evidence_tx_hashes.map((hash) => hash.toLowerCase());

  if (checks.path === 'settled') {
    const { verdict, reason, cited_tx_hashes: cited } = checks.draft;
    return checked(checks, evidence, checks.start_outcome, checks.start_rule, verdict, reason, cited);
  }

  const action = chosenAction(input, checks);
  if (action === null || !checks.allowed_actions.includes(action)) return refusal(checks, 'action_not_allowed');
  // allowed_actions is built inside the ceiling already. This is the same bound again, in case the list is ever edited.
  if (moreGenerous(action, checks.ceiling)) return refusal(checks, 'action_not_allowed');
  const rule = ruleFor(checks, action);
  if (rule === null) return refusal(checks, 'action_not_allowed');
  return checked(checks, evidence, action, rule, input.verdict, input.reason, input.cited_tx_hashes);
}
