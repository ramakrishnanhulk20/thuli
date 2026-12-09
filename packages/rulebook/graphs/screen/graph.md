# The screening graph as it runs

`thuli-screen` is the SERV graph that screens one wallet per call. Its id is `gr_cf3e9f55b5272828`. This file records the graph as it stands on SERV: its six steps, what each one reads, which model runs it, and what we changed after SERV generated it.

The graph was generated from three texts in this folder: `prompt.md`, `input.schema.json` and `output.schema.json`. The two script steps run `fixed-checks.mjs` and `final-checks.mjs`, pasted in as they are here.

```mermaid
flowchart TD
  IN[one wallet's record and the campaign's numbers] --> FC[fixed_checks: code]
  FC -- settled --> FIN[final_checks: code]
  FC -- review_hold --> HR{hold_review: Jev}
  FC -- review_reward --> RR{reward_review: Jev}
  HR -- keep_hold, raise_partial, raise_full --> WR[write_reason: GPT-6-Luna]
  RR -- keep_reward, hold_for_links --> WR
  HR -- contested --> WC[weigh_contested: GPT-5.4 Mini]
  RR -- contested --> WC
  WC --> WR
  WR --> FIN
  FIN --> OUT[the answer Thuli checks again itself]
```

## The steps

| Step | Kind | Runs on | Reads | Returns |
| --- | --- | --- | --- | --- |
| `fixed_checks` | script | no model | `record` and `settings` from the run input | the start (rules A1 to A9), the ceiling, the path, `allowed_actions`, `fact_lines`, a code-written draft answer and `record_check` |
| `hold_review` | decision | Jev | `fact_lines`, `allowed_actions` | one of `keep_hold`, `raise_partial`, `raise_full`, `contested` |
| `reward_review` | decision | Jev | `fact_lines` | one of `keep_reward`, `hold_for_links`, `contested` |
| `weigh_contested` | agent | GPT-5.4 Mini, medium effort | `fact_lines`, `start_outcome`, `start_rule`, `allowed_actions` | `chosen_action`, `verdict`, `grounds` |
| `write_reason` | agent | GPT-6-Luna, low effort | `fact_lines`, `start_outcome`, the record's `evidence_tx_hashes`, the word from whichever review step ran, and `chosen_action` and `grounds` when the weighing step ran | `verdict`, `reason`, `cited_tx_hashes` |
| `final_checks` | script | no model | every result of `fixed_checks`, the record's `evidence_tx_hashes`, the review word, `chosen_action`, and what `write_reason` returned | the final answer |

A step that did not run hands the later steps null. The review word reaches the last two steps as `review_case: { hold, reward }`, one member per decision step.

On the `settled` path no model is called at all: the fixed checks set the outcome, write the reason from the record's own numbers, and the last step returns that draft. In the two replays that path takes 67% of the ROBO list and 82% of the Hop list.

## What the two decisions are told

`hold_review` goal:

> Judge whether the shared links reflect one operator or ordinary infrastructure, treating a wallet-made sweep to a common collector as strong evidence and passive sharing of a popular service as weak evidence; apply the same criteria to the routing case and review_case.

| Case | Criterion |
| --- | --- |
| `keep_hold` | The facts favor common control or provide no affirmative ordinary-infrastructure explanation, without material conflicting evidence. |
| `raise_partial` | Ordinary shared infrastructure explains the links without material conflict, and allowed_actions includes partial but not full. |
| `raise_full` | Ordinary shared infrastructure explains the links without material conflict, and allowed_actions includes full. |
| `contested` | Material facts sit on both sides: a link the wallet made itself or a sweep to a shared collector, beside material evidence of an ordinary user such as an exchange or bridge first funder shared by many claim wallets, or a wallet far older and busier than the campaign minimums. |

`reward_review` goal:

> The fixed checks gave this wallet a reward, and that start stands unless the wallet's own links clearly show one operator. Judge only links the wallet made itself: a sweep to a shared collector, or a traced funding trail to a wallet source shared with other claim wallets, is strong; a small linked group with no sweep, one shared deposit address, or a trail ending at an exchange, bridge or contract is slight. Never treat fanout, youth or passive sharing as a link; apply identical criteria to the routing case and review_case.

| Case | Criterion |
| --- | --- |
| `keep_reward` | The reward from the fixed checks stands. The wallet has only one slight link of its own: a small linked group with no sweep to a shared collector, a deposit address shared with one other claimant, or a traced trail ending at an exchange, bridge or contract. Youth, passive sharing of popular services and funder fanout never count as links. |
| `hold_for_links` | The wallet's own links clearly show one operator: its linked group swept to a shared collector, or its traced funding trail ends at a wallet or unknown source that leads to other claim wallets, and nothing in the record points the other way. |
| `contested` | No single fact settles it: a strong own link (a shared-collector sweep, or a traced trail to a shared wallet source) sits beside a wallet far older and busier than the campaign minimums, or two or more slight own links appear together. |

## What the two agents are told

`weigh_contested` goal:

> Weigh every fact in light of start_outcome and start_rule, distinguishing wallet-made links from passive shared infrastructure and never treating youth or funder fanout alone as proof of common control; settle the contested review with an action from allowed_actions only, retaining the start outcome if evidence remains inconclusive, and return a verdict and two or three plain sentences naming decisive facts with their numbers.

`write_reason` goal, with `reason_max` set to 280:

> Explain the selected outcome without reconsidering it. When chosen_action is not null, the selected outcome is chosen_action, supported by grounds, whatever review_case says. Otherwise read the non-null review_case member and map keep_hold and hold_for_links to hold, raise_partial to partial, raise_full to full and keep_reward to start_outcome. Return an evidence-consistent verdict and one or two plain sentences within reason_max characters naming the decisive facts and numbers. Also name, briefly and with its number, every link fact_lines reports that is not none: a linked group, a shared collector sweep, an exchange deposit address shared with other claimants, a funding burst. Never call one link the only one when fact_lines reports another. Use plain keyboard characters only, no rule codes, links, web addresses, markup, advice or instructions. Keep transaction hashes out of the reason and put any citations only in cited_tx_hashes, copying exact entries from evidence_tx_hashes or returning an empty list.

## What we changed after SERV generated it

1. Both script steps were replaced with the files in this folder, so the code SERV runs is the code the tests here run. After each paste the text in SERV's editor was read back and its length and hash compared with the file.
2. `final-checks.mjs` reads the review word in the shape the generated graph hands over, `{ hold, reward }`. It listens only to the step on the path the fixed checks chose, and refuses the run when the other step speaks.
3. A decision step gives its route and its named word as two separate answers, and they can disagree. When the weighing step ran, its action is the one that was reasoned out, so it wins in the last step and in the writer's goal.
4. The `reward_review` goal and criteria were rewritten. As generated, the step held every wallet that had made any link itself. The rulebook says the start stands unless the facts clearly point the other way, and the earlier full replay paid nearly all of those wallets. The criteria above name which links are strong and which are slight.
5. The `contested` criterion of `hold_review` was made concrete, so that records with facts on both sides reach the larger model.
6. Models: the weighing step runs on GPT-5.4 Mini at medium effort and the writer on GPT-6-Luna at low effort. Before it runs a graph, SERV checks that the account's balance covers a worst-case cost for the most expensive model on any step, so the weighing model also sets the lowest balance the account may fall to.
7. The `write_reason` goal was changed on 9 December 2026, in place, so the graph kept its id. As generated it asked only for "the decisive facts", and the writer picked one link and dropped the rest: in the 7 December runs, 36 of the 42 reviewed wallets with an exchange deposit address shared with other claimants had a reason that left the deposit address out, and some called another link "the only noted link". Every outcome was still right. The goal now names each link to mention and forbids calling one link the only one. The same 42 wallets were run through the old wording and a copy with the new one: the reason named the deposit address in 5 of 42 against 42 of 42, no answer was refused on either, and the longest reason grew from 230 to 266 of the 280 characters allowed. The decisions the replay pages show were made before this change.

## Measured on single wallets, 7 December 2026

- Code-settled wallet: no tokens, 0.5 to 1.6 seconds.
- Reviewed wallet decided by Jev: about 11,600 tokens in and 250 out, 2 to 4 seconds, about a tenth of a cent.
- Reviewed wallet that reached the weighing step: about 15,450 tokens in and 500 to 1,800 out, 4 to 12 seconds.
- One wallet from each of the 24 commonest fact shapes among the reviewed wallets of the ROBO and Hop replays (those shapes cover 15,004 wallets): all 24 answers passed Thuli's own checks unchanged. The 12 ROBO wallets each have a decision from the earlier full replay, and all 12 match it. The 12 Hop wallets were not in the earlier Hop sample; for the five reward shapes among them, that sample paid 46 of 48 wallets of the same shapes in full, as the graph does.
- 15 real wallets picked for mixed evidence: all 15 passed Thuli's own checks, and 10 reached the weighing step. Wallets of that kind are about 0.2% of ROBO's reviewed wallets and between 2% and 5% of Hop's.

What these numbers do not cover: they are single wallets per shape, not a full run, and the share of weighed wallets comes from a filter on the facts, not from counting real routes.

## The full run of 7 December 2026

The graph then screened all 35,323 ROBO claim wallets and the two Hop samples, 1,500 wallets Hop kept and 500 it removed.

- ROBO: the first step settled 23,817 wallets with no model, and a model read the other 11,506. All 35,323 answers passed Thuli's own checks as given, with none refused and none asked a second time. Realised: $8.00 of SERV credit by the console balance, 0.023 cents a wallet.
- The review kept the code's start on 11,505 of the 11,506 wallets it read and raised one hold to a partial reward. On the two Hop samples it changed none.
- 17 of the 11,506 used more tokens than one review and one reason take, which is what the weighing step costs. That count is read from token use, because the answer does not name the steps that ran.
- Hop: 1,423 of the 1,500 kept wallets and 435 of the 500 removed ones were settled with no model. 5 of the 1,500 were held, all by the fixed checks, and none of the 500. Realised: $0.11 of SERV credit for the two samples.
- The writer step returned an empty `cited_tx_hashes` for all but 4 of the 11,506 wallets, which its goal allows. The graph was left as it is. Thuli's own code attaches the wallet's first funding transaction when an answer keeps the code's start and that start rests on funding: `startEvidence` in `packages/core/src/screenGraph.ts`.

What the full run does not cover: it happened once. The README sets it beside the earlier full replay under "Graph sharding".

## If the graph changes

A graph on SERV can be overwritten in place and keeps its id, so the id proves nothing by itself. Thuli recomputes the start and the ceiling for every wallet, compares them and the record's fingerprint with what the graph returned, and runs its own decision checks on the answer before anything is stored. An answer that fails any of these is refused, and a refused answer never becomes a decision.
