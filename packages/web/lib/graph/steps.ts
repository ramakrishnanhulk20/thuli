// The screening graph's six steps, as packages/rulebook/graphs/screen/graph.md records them. A test reads that file
// and fails when a step or a model named here is not in it.

export interface GraphStep {
  id: string;
  name: string;
  /** What runs the step: 'Code', or the model's name. */
  runsOn: string;
  usesModel: boolean;
}

export const SCREEN_STEPS = {
  fixedChecks: { id: 'fixed_checks', name: 'Fixed checks', runsOn: 'Code', usesModel: false },
  holdReview: { id: 'hold_review', name: 'Hold review', runsOn: 'Jev', usesModel: true },
  rewardReview: { id: 'reward_review', name: 'Reward review', runsOn: 'Jev', usesModel: true },
  weighContested: { id: 'weigh_contested', name: 'Weigh contested', runsOn: 'GPT-5.4 Mini', usesModel: true },
  writeReason: { id: 'write_reason', name: 'Write reason', runsOn: 'GPT-6-Luna', usesModel: true },
  finalChecks: { id: 'final_checks', name: 'Final checks', runsOn: 'Code', usesModel: false },
} as const satisfies Record<string, GraphStep>;

export const SCREEN_PATH_NAMES = ['settled', 'review_hold', 'review_reward'] as const;
export type ScreenPathName = (typeof SCREEN_PATH_NAMES)[number];

/** ran: the path goes through the step. skipped: it does not. unnamed: the graph's answer does not say. */
export type StepState = 'ran' | 'skipped' | 'unnamed';

export interface TracedStep {
  step: GraphStep;
  state: StepState;
  /** One sentence on what the step did, or why it did not run, for this path. */
  note: string;
}

export function isScreenPath(value: unknown): value is ScreenPathName {
  return SCREEN_PATH_NAMES.some((name) => name === value);
}

const REVIEW_NOTE = {
  review_hold: "Asked one question: do this wallet's shared links look like one operator, or like ordinary shared services.",
  review_reward: 'Asked one question: do the links this wallet made itself clearly show one operator.',
} as const;

/**
 * The six steps in graph order, each marked for one path. The weighing step is never marked as run: it runs only when
 * a review finds evidence on both sides, and the graph's answer does not name it.
 */
export function tracePath(path: ScreenPathName): TracedStep[] {
  const { fixedChecks, holdReview, rewardReview, weighContested, writeReason, finalChecks } = SCREEN_STEPS;
  if (path === 'settled') {
    const notNeeded = "No judgement could change this wallet's outcome, so no model was asked.";
    const sameReason = 'Not needed, for the same reason.';
    return [
      { step: fixedChecks, state: 'ran', note: "Worked out the nine fixed checks, the start and the ceiling, and wrote the reason from the wallet's own numbers." },
      { step: holdReview, state: 'skipped', note: notNeeded },
      { step: rewardReview, state: 'skipped', note: sameReason },
      { step: weighContested, state: 'skipped', note: sameReason },
      { step: writeReason, state: 'skipped', note: 'The code step wrote the reason.' },
      { step: finalChecks, state: 'ran', note: 'Checked the finished answer before returning it.' },
    ];
  }
  const reviewsHold = path === 'review_hold';
  const otherReview = reviewsHold
    ? 'This step is for a rewarded wallet that made links itself.'
    : 'This step is for a held wallet the code would allow more for.';
  return [
    {
      step: fixedChecks,
      state: 'ran',
      note: reviewsHold
        ? 'Worked out the nine fixed checks, the start and the ceiling. The hold has room above it, so a model is asked.'
        : 'Worked out the nine fixed checks, the start and the ceiling. The wallet made links itself, so a model is asked.',
    },
    { step: holdReview, state: reviewsHold ? 'ran' : 'skipped', note: reviewsHold ? REVIEW_NOTE.review_hold : otherReview },
    { step: rewardReview, state: reviewsHold ? 'skipped' : 'ran', note: reviewsHold ? otherReview : REVIEW_NOTE.review_reward },
    { step: weighContested, state: 'unnamed', note: "Runs only when the review finds evidence on both sides. The graph's answer does not say whether it ran here." },
    { step: writeReason, state: 'ran', note: 'Worded the reason in at most 280 characters.' },
    { step: finalChecks, state: 'ran', note: 'Checked the finished answer before returning it.' },
  ];
}
