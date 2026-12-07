// The first step of the SERV graph "thuli-appeal-review": it works the appealed wallet's fixed checks out again and
// sorts the decision by whether a judgement was ever involved. Only a judged decision goes on to the larger model.
// A script step has no imports, so the fixed checks below are the same code, character for character, as
// ../screen/fixed-checks.mjs; packages/core/test/appealGraph.test.ts fails if the two ever differ. The appellant's own
// words are not in the run input: this graph reviews the decision, never the appeal text (C35).

const OUTCOMES = ['full', 'partial', 'hold', 'exclude'];
const ACCOUNT_TYPES = ['eoa', 'contract', 'delegated_eoa', 'unknown'];
const FUNDER_KINDS = ['exchange', 'bridge', 'contract', 'wallet', 'unknown', 'none'];
const FACT_WORDS = {
  walletAgeDays: 'wallet age',
  txCountAtSnapshot: 'transaction count',
  accountType: 'account type',
  firstFunder: 'first funder',
  group: 'linked group',
  sharedDepositAddress: 'shared deposit address',
  claimPaidToOtherAddress: 'where the claim was paid',
  evidenceTxs: 'evidence transactions',
};
const FUNDER_WORDS = {
  exchange: 'an exchange',
  bridge: 'a bridge',
  contract: 'a contract',
  wallet: 'a wallet',
  unknown: 'an unlabelled address',
};
const TX_HASH = /^0x[0-9a-f]{64}$/;
const MAX_EVIDENCE_TXS = 256;

const isCount = (value) => Number.isInteger(value) && value >= 0;
const isCountOrNull = (value) => value === null || isCount(value);
const isFlag = (value) => value === true || value === false;
const atLeast = (value, floor) => Number.isInteger(value) && value >= floor;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// The graph checks run input against its schema, but a schema edit in the console must not be able to turn a
// malformed record into a reward, so the shape is checked here too and anything else ends in a hold (C11).
function readable(input) {
  if (!isObject(input) || !isObject(input.record) || !isObject(input.settings)) return false;
  const r = input.record;
  const s = input.settings;
  return (
    isCountOrNull(r.wallet_age_days) &&
    isCountOrNull(r.tx_count) &&
    ACCOUNT_TYPES.includes(r.account_type) &&
    FUNDER_KINDS.includes(r.first_funder_kind) &&
    isCountOrNull(r.first_funder_claim_wallets) &&
    FUNDER_KINDS.includes(r.traced_funder_kind) &&
    isCountOrNull(r.traced_funder_claim_wallets) &&
    isCount(r.group_size) &&
    isCountOrNull(r.group_same_funder) &&
    isFlag(r.group_swept_to_shared_collector) &&
    isFlag(r.group_links_made_by_wallet) &&
    isFlag(r.group_authored_evidence) &&
    isCount(r.shared_deposit_claimants) &&
    isCount(r.funding_burst_wallets) &&
    (r.claim_paid_to_other_address === null || isFlag(r.claim_paid_to_other_address)) &&
    Array.isArray(r.evidence_tx_hashes) &&
    r.evidence_tx_hashes.length <= MAX_EVIDENCE_TXS &&
    r.evidence_tx_hashes.every((hash) => typeof hash === 'string' && TX_HASH.test(hash)) &&
    Array.isArray(r.unreadable_facts) &&
    r.unreadable_facts.every((name) => Object.prototype.hasOwnProperty.call(FACT_WORDS, name)) &&
    isCount(s.min_wallet_age_days) &&
    isCount(s.min_tx_count) &&
    atLeast(s.group_min_size, 2) &&
    atLeast(s.funder_fanout_min, 2) &&
    atLeast(s.burst_min_wallets, 2) &&
    isFlag(s.allow_partial)
  );
}

// No check depends on the evidence list, so a missing list never counts as an unread fact.
const unreadFacts = (r) => r.unreadable_facts.filter((name) => name !== 'evidenceTxs');

// Written without the newer null operators: nothing says which JavaScript version the graph sandbox runs.
const sameFunderCount = (r) => (r.group_same_funder === null ? 0 : r.group_same_funder);

const selfLinkedGroup = (r, s) =>
  r.group_size >= s.group_min_size &&
  r.group_authored_evidence &&
  (r.group_swept_to_shared_collector || sameFunderCount(r) >= s.group_min_size);

const inBurst = (r, s) => r.funding_burst_wallets >= s.burst_min_wallets;

const limitedToPartial = (r, s) =>
  (r.wallet_age_days !== null && r.wallet_age_days < s.min_wallet_age_days) ||
  (r.tx_count !== null && r.tx_count < s.min_tx_count) ||
  inBurst(r, s);

function startFor(r, s) {
  if (
    r.wallet_age_days === null ||
    r.tx_count === null ||
    r.account_type === 'unknown' ||
    r.claim_paid_to_other_address === null ||
    unreadFacts(r).length > 0
  ) {
    return { outcome: 'hold', rule: 'A1' };
  }
  if (r.account_type === 'contract') return { outcome: 'hold', rule: 'A2' };
  if (selfLinkedGroup(r, s)) return { outcome: 'exclude', rule: 'A3' };
  if (r.group_size >= s.group_min_size) return { outcome: 'hold', rule: 'A4' };
  if (
    (r.first_funder_kind === 'wallet' || r.first_funder_kind === 'unknown') &&
    r.first_funder_claim_wallets !== null &&
    r.first_funder_claim_wallets >= s.funder_fanout_min
  ) {
    return { outcome: 'hold', rule: 'A5' };
  }
  if (r.shared_deposit_claimants >= 2) return { outcome: 'hold', rule: 'A6' };
  if (r.claim_paid_to_other_address) return { outcome: 'hold', rule: 'A7' };
  if (limitedToPartial(r, s)) return { outcome: s.allow_partial ? 'partial' : 'hold', rule: 'A8' };
  return { outcome: 'full', rule: 'A9' };
}

function ceilingFor(r, s) {
  if (r.wallet_age_days === null || r.tx_count === null) return 'hold';
  if (r.account_type === 'unknown' || r.account_type === 'contract') return 'hold';
  if (unreadFacts(r).length > 0 || r.claim_paid_to_other_address === null) return 'hold';
  if (selfLinkedGroup(r, s)) return 'exclude';
  if (r.claim_paid_to_other_address === true) return 'hold';
  if (limitedToPartial(r, s)) return s.allow_partial ? 'partial' : 'hold';
  return 'full';
}

const moreGenerous = (a, b) => OUTCOMES.indexOf(a) < OUTCOMES.indexOf(b);

// Links the wallet has beyond a funder count. Rule B1 may hold a wallet heading to a reward only on these (C47).
const ownLinks = (r) => r.group_links_made_by_wallet || r.shared_deposit_claimants >= 1 || r.traced_funder_kind !== 'none';

// Which wallets a judgement may move at all. Everything else is settled here, with no model step.
function pathFor(r, s, start, ceiling) {
  if (['A4', 'A5', 'A6'].includes(start.rule) && moreGenerous(ceiling, 'hold')) return 'review_hold';
  const headsToReward = start.outcome === 'full' || start.outcome === 'partial';
  // A funding burst keeps its partial whatever anyone says, so it never goes to review (C45).
  const burstPartial = start.outcome === 'partial' && inBurst(r, s);
  if (['A8', 'A9'].includes(start.rule) && headsToReward && !burstPartial && ownLinks(r)) return 'review_reward';
  return 'settled';
}

function allowedActions(path, start, ceiling, s) {
  if (path === 'review_hold') {
    const raises = ['full', 'partial'].filter(
      (action) => !moreGenerous(action, ceiling) && (action !== 'partial' || s.allow_partial),
    );
    return [...raises, 'hold'];
  }
  if (path === 'review_reward') return [start.outcome, 'hold'];
  return [start.outcome];
}

const yesNo = (flag) => (flag ? 'yes' : 'no');

function factLines(r, s, start, ceiling) {
  const lines = [];
  lines.push(
    r.wallet_age_days === null
      ? 'Wallet age: could not be read.'
      : `Wallet age: ${r.wallet_age_days} days at the snapshot. The campaign minimum is ${s.min_wallet_age_days} days.`,
  );
  lines.push(
    r.tx_count === null
      ? 'Transactions sent before the snapshot: could not be read.'
      : `Transactions sent before the snapshot: ${r.tx_count}. The campaign minimum is ${s.min_tx_count}.`,
  );
  lines.push(`Account type: ${r.account_type}.`);
  if (r.first_funder_kind === 'none') {
    lines.push('First funder: none on record.');
  } else {
    const fanout =
      r.first_funder_claim_wallets === null
        ? 'How many claim wallets it first funded could not be read.'
        : `It first funded ${r.first_funder_claim_wallets} claim wallets on this list, this one included.`;
    lines.push(`First funder: ${FUNDER_WORDS[r.first_funder_kind]}. ${fanout}`);
  }
  if (r.traced_funder_kind !== 'none') {
    const traced =
      r.traced_funder_claim_wallets === null ? '' : ` It leads to ${r.traced_funder_claim_wallets} claim wallets on this list.`;
    lines.push(`Traced funding trail: ends at ${FUNDER_WORDS[r.traced_funder_kind]}.${traced}`);
  } else {
    lines.push('Traced funding trail: none traced.');
  }
  if (r.group_size > 0) {
    const sameFunder = r.group_same_funder === null ? 'not measured' : String(r.group_same_funder);
    lines.push(
      `Linked group: ${r.group_size} claim wallets. Funded by one source in a short window: ${sameFunder}. Swept to a shared collector: ${yesNo(r.group_swept_to_shared_collector)}. This wallet made links itself: ${yesNo(r.group_links_made_by_wallet)}.`,
    );
  } else {
    lines.push('Linked group: none.');
  }
  lines.push(
    r.shared_deposit_claimants > 0
      ? `Exchange deposit address shared with other claimants: ${r.shared_deposit_claimants}.`
      : 'Exchange deposit address shared with other claimants: none.',
  );
  lines.push(
    r.funding_burst_wallets > 0
      ? `Funding burst: one exchange first funded ${r.funding_burst_wallets} claim wallets on the same day in near-equal amounts.`
      : 'Funding burst: none.',
  );
  lines.push(
    r.claim_paid_to_other_address === null
      ? 'Claim paid to another address: could not be read.'
      : `Claim paid to another address: ${yesNo(r.claim_paid_to_other_address)}.`,
  );
  lines.push(`Fixed checks: ${start.outcome} under rule ${start.rule}. The most the code allows is ${ceiling}.`);
  return lines;
}

function ceilingCause(r, s) {
  if (r.claim_paid_to_other_address === true) return 'its claim was paid to another address';
  if (inBurst(r, s)) return 'it was first funded in a burst and this campaign has partial rewards off';
  return 'it is newer or quieter than the campaign minimums and this campaign has partial rewards off';
}

// The answer for the fixed-check outcome, written by code. On the settled path it is the answer; no model writes one.
function draftFor(r, s, start, path) {
  const firstFunding = r.first_funder_kind !== 'none' && r.evidence_tx_hashes.length > 0 ? [r.evidence_tx_hashes[0]] : [];
  const age = `${r.wallet_age_days} days old with ${r.tx_count} transactions before the snapshot`;
  const minimums = `${s.min_wallet_age_days} days and ${s.min_tx_count} transactions`;
  // A hold that goes to review has no ceiling cause to name: the code allows more, and the review decides.
  const holdTail =
    path === 'settled'
      ? `, and ${ceilingCause(r, s)}, so the hold stands for a person to review.`
      : ', so the fixed checks hold it for a person to review.';
  switch (start.rule) {
    case 'A1': {
      const unread = new Set(unreadFacts(r));
      if (r.wallet_age_days === null) unread.add('walletAgeDays');
      if (r.tx_count === null) unread.add('txCountAtSnapshot');
      if (r.account_type === 'unknown') unread.add('accountType');
      if (r.claim_paid_to_other_address === null) unread.add('claimPaidToOtherAddress');
      const words = Object.keys(FACT_WORDS)
        .filter((name) => unread.has(name))
        .map((name) => FACT_WORDS[name]);
      return {
        verdict: 'unclear',
        reason: `Thuli could not read these facts for this wallet: ${words.join(', ')}. Doubt means hold, so a person reviews it.`,
        cited_tx_hashes: [],
      };
    }
    case 'A2':
      return {
        verdict: 'unclear',
        reason: 'This address is a contract, not a personal wallet. The fixed checks hold every contract for a person to review.',
        cited_tx_hashes: [],
      };
    case 'A3': {
      const how = [];
      if (r.group_swept_to_shared_collector) how.push('the group swept its funds to one shared collector');
      if (sameFunderCount(r) >= s.group_min_size) how.push(`${r.group_same_funder} of them were funded by one source in a short window`);
      return {
        verdict: 'likely_farm',
        reason: `This wallet is one of ${r.group_size} claim wallets it linked itself: ${how.join(', and ')}. Links a wallet makes itself are what rule A3 excludes on.`,
        cited_tx_hashes: [],
      };
    }
    case 'A4':
      return {
        verdict: 'unclear',
        reason: `This wallet is in a linked group of ${r.group_size} claim wallets${holdTail}`,
        cited_tx_hashes: [],
      };
    case 'A5':
      return {
        verdict: 'unclear',
        reason: `Its first funder, ${FUNDER_WORDS[r.first_funder_kind]}, also first funded ${r.first_funder_claim_wallets} claim wallets on this list${holdTail}`,
        cited_tx_hashes: firstFunding,
      };
    case 'A6':
      return {
        verdict: 'unclear',
        reason: `It shares an exchange deposit address with ${r.shared_deposit_claimants} other claimants${holdTail}`,
        cited_tx_hashes: [],
      };
    case 'A7':
      return {
        verdict: 'unclear',
        reason: 'The reward claim for this wallet was paid to a different address, so a person reviews it before any reward.',
        cited_tx_hashes: [],
      };
    case 'A8':
      if (inBurst(r, s) && start.outcome === 'partial') {
        return {
          verdict: 'unclear',
          reason: `First funded in a burst of ${r.funding_burst_wallets} wallets from one exchange on one day in near-equal amounts. A funding pattern alone does not prove one owner, so the reward is partial.`,
          cited_tx_hashes: firstFunding,
        };
      }
      if (start.outcome === 'partial') {
        return {
          verdict: 'unclear',
          reason: `The wallet is ${age}. The campaign asks for at least ${minimums}, so the reward is partial.`,
          cited_tx_hashes: [],
        };
      }
      return {
        verdict: 'unclear',
        reason: inBurst(r, s)
          ? `First funded in a burst of ${r.funding_burst_wallets} wallets from one exchange on one day. This campaign has partial rewards off, so a person reviews it.`
          : `The wallet is ${age}. The campaign asks for at least ${minimums} and has partial rewards off, so a person reviews it.`,
        cited_tx_hashes: [],
      };
    default:
      return {
        verdict: 'ordinary_user',
        reason: `The wallet is ${age}, at or above the campaign minimums of ${minimums}, and no fixed check limits it.`,
        cited_tx_hashes: [],
      };
  }
}

const DECISION_RULES = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B1', 'B2'];
const MAX_REASON_CHARS = 280;

function readableDecision(decision) {
  return (
    isObject(decision) &&
    OUTCOMES.includes(decision.action) &&
    DECISION_RULES.includes(decision.rule) &&
    typeof decision.reason === 'string' &&
    decision.reason.length <= MAX_REASON_CHARS
  );
}

// Every decision Thuli can store for a record is one of these: the start kept, a hold raised under B2, a reward held
// under B1, or a hold under A1 because the screening itself failed its checks. Anything else did not come from the
// rules, and no model is asked about it.
function kindFor(decision, start, path, allowed) {
  if (decision.action === 'hold' && decision.rule === 'A1' && start.rule !== 'A1') return 'held_on_doubt';
  const keptStart =
    decision.action === start.outcome &&
    (decision.rule === start.rule ||
      // A raise the ceiling brought back down to the hold keeps the name B2, and only a hold with no room above it can be one.
      (decision.rule === 'B2' && path === 'settled' && ['A4', 'A5', 'A6'].includes(start.rule)) ||
      (decision.rule === 'B1' && ['A8', 'A9'].includes(start.rule) && decision.action === 'hold'));
  const raised = path === 'review_hold' && decision.rule === 'B2' && decision.action !== 'hold' && allowed.includes(decision.action);
  const held = path === 'review_reward' && decision.rule === 'B1' && decision.action === 'hold';
  if (!keptStart && !raised && !held) return 'inconsistent';
  return path === 'settled' ? 'fixed_by_code' : 'judged';
}

const UNREADABLE_APPEAL = {
  input_ok: false,
  start_outcome: 'hold',
  start_rule: 'A1',
  ceiling: 'hold',
  path: 'settled',
  allowed_actions: ['hold'],
  fact_lines: [],
  kind: 'inconsistent',
  reason_is_code_written: false,
  appealed: { action: 'hold', rule: 'A1', reason: '' },
};

export default function recheck(input) {
  if (!readable(input) || !readableDecision(input.decision)) return { result: UNREADABLE_APPEAL, case: 'no_review' };
  const r = input.record;
  const s = input.settings;
  const decision = input.decision;
  const start = startFor(r, s);
  const ceiling = ceilingFor(r, s);
  const path = pathFor(r, s, start, ceiling);
  const allowed = allowedActions(path, start, ceiling, s);
  const kind = kindFor(decision, start, path, allowed);
  // A reason the code step wrote is backed by the record by construction, so no model needs to read it.
  const codeWritten = kind === 'fixed_by_code' && decision.reason === draftFor(r, s, start, path).reason;
  const result = {
    input_ok: true,
    start_outcome: start.outcome,
    start_rule: start.rule,
    ceiling,
    path,
    allowed_actions: allowed,
    fact_lines: factLines(r, s, start, ceiling),
    kind,
    reason_is_code_written: codeWritten,
    appealed: { action: decision.action, rule: decision.rule, reason: decision.reason },
  };
  if (kind === 'judged') return { result, case: 'judged' };
  if (kind === 'fixed_by_code' && !codeWritten) return { result, case: 'check_reason' };
  return { result, case: 'no_review' };
}
