// The last step of the SERV graph "thuli-appeal-review": it turns the re-check, and on a judged decision the second
// judge's answer, into advice for the campaign owner. The advice is one of three words and is never an action: Thuli
// stores it beside the appeal and no code reads it when the owner settles (C17). Model text is checked like the
// screening graph checks a reason, and a text that fails is refused or dropped whole, never repaired.

const OUTCOMES = ['full', 'partial', 'hold', 'exclude'];
const FIXED_RULES = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'];
const PATHS = ['settled', 'review_hold', 'review_reward'];
const KINDS = ['fixed_by_code', 'judged', 'held_on_doubt', 'inconsistent'];
const MAX_REASON_CHARS = 280;
const FORBIDDEN_IN_REASON = ['http', 'www.', '<', '>', ']('];
const KEYBOARD_ONLY = /^[\x20-\x7e]+$/;
const PREFIXED_RUN = /0[xX][0-9a-fA-F]+/g;
const BARE_RUN = /[0-9a-fA-F]{16,}/g;
const FULL_HASH = /^0[xX][0-9a-fA-F]{64}$/;
const HEX_LETTER = /[a-fA-F]/;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
const moreGenerous = (a, b) => OUTCOMES.indexOf(a) < OUTCOMES.indexOf(b);

function usable(recheck) {
  return (
    isObject(recheck) &&
    (recheck.input_ok === true || recheck.input_ok === false) &&
    OUTCOMES.includes(recheck.start_outcome) &&
    FIXED_RULES.includes(recheck.start_rule) &&
    OUTCOMES.includes(recheck.ceiling) &&
    PATHS.includes(recheck.path) &&
    KINDS.includes(recheck.kind) &&
    Array.isArray(recheck.allowed_actions) &&
    recheck.allowed_actions.every((action) => OUTCOMES.includes(action)) &&
    (recheck.reason_is_code_written === true || recheck.reason_is_code_written === false) &&
    isObject(recheck.appealed) &&
    OUTCOMES.includes(recheck.appealed.action)
  );
}

function hashesNamed(text) {
  const hashes = [];
  for (const run of text.match(PREFIXED_RUN) || []) {
    if (!FULL_HASH.test(run)) return null;
    hashes.push(`0x${run.slice(2).toLowerCase()}`);
  }
  const bare = text.replace(PREFIXED_RUN, ' ').match(BARE_RUN) || [];
  return bare.some((run) => HEX_LETTER.test(run)) ? null : hashes;
}

// The word for what is wrong with a model's text, or null when it may be shown to the owner as it is.
function textProblem(text, evidence) {
  if (!isText(text) || text.trim() === '') return 'text_missing';
  if (text.length > MAX_REASON_CHARS) return 'text_too_long';
  const lowered = text.toLowerCase();
  if (!KEYBOARD_ONLY.test(text) || FORBIDDEN_IN_REASON.some((token) => lowered.includes(token))) return 'text_not_plain';
  const named = hashesNamed(text);
  if (named === null) return 'text_bad_hash';
  return named.every((hash) => evidence.includes(hash)) ? null : 'hash_not_in_record';
}

function answer(recheck, advice, reason, second, backed, gap, refused) {
  const known = usable(recheck);
  return {
    advice,
    reason,
    kind: known ? recheck.kind : 'inconsistent',
    start_outcome: known ? recheck.start_outcome : 'hold',
    start_rule: known ? recheck.start_rule : 'A1',
    code_allows: known ? recheck.ceiling : 'hold',
    second_action: second,
    reason_backed: backed,
    gap,
    refused,
  };
}

const refusal = (recheck, refused) => answer(recheck, 'unclear', '', null, null, null, refused);

export default function finalAdvice(input) {
  const recheck = isObject(input) ? input.recheck : null;
  if (!usable(recheck)) return refusal(null, 'bad_checks');
  if (!recheck.input_ok) return refusal(recheck, 'bad_input');
  if (!Array.isArray(input.evidence_tx_hashes) || !input.evidence_tx_hashes.every(isText)) return refusal(recheck, 'bad_checks');
  const evidence = input.evidence_tx_hashes.map((hash) => hash.toLowerCase());
  const start = `${recheck.start_outcome} under rule ${recheck.start_rule}`;

  if (recheck.kind === 'inconsistent') {
    return answer(
      recheck,
      'unclear',
      `The stored decision does not follow from the fixed checks for this record, which give ${start}. A person should screen this wallet again.`,
      null,
      null,
      null,
      null,
    );
  }
  if (recheck.kind === 'held_on_doubt') {
    // An appeal never lowers a decision, so a start below a hold upholds it and one equal to it leaves the call open.
    const advice = moreGenerous(recheck.start_outcome, 'hold') ? 'reverse' : recheck.start_outcome === 'hold' ? 'unclear' : 'uphold';
    return answer(
      recheck,
      advice,
      `This hold came from a screening that could not finish its own checks, not from the wallet's facts. On the record, the fixed checks give ${start}.`,
      null,
      null,
      null,
      null,
    );
  }

  const checkedByModel = input.reason_check === 'backed' || input.reason_check === 'not_backed';
  // A decision step names its route and its outcome in two separate answers, so the two can disagree. The gap writer
  // runs only on the not_backed route, so a gap in hand means that route was taken whatever the word says. The reason
  // counts as backed only when the word and the route agree.
  const gapWritten = input.gap !== null && input.gap !== undefined;
  const backedByModel = input.reason_check === 'backed' && !gapWritten;
  const gapFor = (backed) => (!backed && textProblem(input.gap, evidence) === null ? input.gap : null);

  if (recheck.kind === 'fixed_by_code') {
    if (!recheck.reason_is_code_written && !checkedByModel) return refusal(recheck, 'reason_check_missing');
    const backed = recheck.reason_is_code_written || backedByModel;
    if (backed) {
      return answer(
        recheck,
        'uphold',
        `Rule ${recheck.start_rule} set this outcome in code and no review step could move it. The reason given matches the record. The most the code allows for this wallet is ${recheck.ceiling}.`,
        null,
        true,
        null,
        null,
      );
    }
    return answer(
      recheck,
      'unclear',
      `Rule ${recheck.start_rule} set this outcome in code, but the reason the wallet was given says something the record does not show. A person should read it.`,
      null,
      false,
      gapFor(false),
      null,
    );
  }

  const second = input.second_action;
  if (second !== 'cannot_tell' && !(OUTCOMES.includes(second) && recheck.allowed_actions.includes(second))) {
    return refusal(recheck, 'second_not_allowed');
  }
  const problem = textProblem(input.grounds, evidence);
  if (problem !== null) return refusal(recheck, problem);
  if (!checkedByModel) return refusal(recheck, 'reason_check_missing');
  const backed = backedByModel;
  let advice = 'unclear';
  if (second !== 'cannot_tell') {
    if (moreGenerous(second, recheck.appealed.action)) advice = 'reverse';
    else if (backed) advice = 'uphold';
  }
  return answer(recheck, advice, input.grounds, second === 'cannot_tell' ? null : second, backed, gapFor(backed), null);
}
