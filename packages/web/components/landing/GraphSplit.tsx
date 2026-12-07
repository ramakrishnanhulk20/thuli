import Link from 'next/link';
import * as motion from 'motion/react-client';
import { formatInt, formatPercent, formatUsdCents } from '@/lib/format';
import { SCREEN_STEPS } from '@/lib/graph/steps';
import { loadRuns } from '@/lib/replay/load';
import { Drop } from '../Drop';
import shared from './landing.module.css';
import styles from './graphSplit.module.css';

const reveal = (index: number) => ({
  initial: { opacity: 0, y: 24 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, amount: 0.2 },
  transition: { duration: 0.7, ease: [0.16, 1, 0.3, 1] as [number, number, number, number], delay: index * 0.08 },
});

// The diagram's own units. The stream is 200 wide at the top and splits by the measured share.
const VIEW_W = 360;
const VIEW_H = 660;
const LEFT = 16;
const STREAM = 200;
const DETOUR = 129;
const TOP = 26;
const SPLIT_Y = 128;
const OUT_Y = 216;
const IN_Y = 476;
const JOIN_Y = 560;
const BOTTOM = 640;
const GATE_Y = { fixed: 104, review: 252, write: 452, final: 580 };
const DROP_PATH = 'M0 -4.3C0 -4.3 -3 -0.7 -3 1.3a3 3 0 0 0 6 0C3 -0.7 0 -4.3 0 -4.3Z';
const INK = '#efeae0';
const ACCENT = '#ffb01f';
// A drop on a model lane is plain until the code step sends it to a model, and plain again once it rejoins. The lane
// is about 780 units long: the split is 102 along it and the join 700.
const TURNS_GOLD = `${INK};${INK};${ACCENT};${ACCENT};${INK};${INK}`;
const TURNS_GOLD_AT = '0;0.13;0.16;0.87;0.9;1';

const tenth = (value: number) => Math.round(value * 10) / 10;

// From (x, SPLIT_Y) out to the model side, down it, and back to (x, JOIN_Y).
function outAndBack(x: number): string {
  const far = tenth(x + DETOUR);
  return `C${x} ${SPLIT_Y + 44} ${far} ${SPLIT_Y + 44} ${far} ${OUT_Y}L${far} ${IN_Y}C${far} ${IN_Y + 42} ${x} ${IN_Y + 42} ${x} ${JOIN_Y}`;
}

function backAndIn(x: number): string {
  const far = tenth(x + DETOUR);
  return `C${x} ${IN_Y + 42} ${far} ${IN_Y + 42} ${far} ${IN_Y}L${far} ${OUT_Y}C${far} ${SPLIT_Y + 44} ${x} ${SPLIT_Y + 44} ${x} ${SPLIT_Y}`;
}

const straightLane = (x: number) => `M${x} ${TOP}L${x} ${BOTTOM}`;
const modelLane = (x: number) => `M${x} ${TOP}L${x} ${SPLIT_Y}${outAndBack(x)}L${x} ${BOTTOM}`;

function lanes(from: number, to: number, count: number): number[] {
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, index) => tenth(from + step * (index + 0.5)));
}

export function GraphSplit() {
  const { before, after } = loadRuns();
  const { paths } = after;
  if (paths === null) return null;

  const { fixedChecks, holdReview, rewardReview, weighContested, writeReason, finalChecks } = SCREEN_STEPS;
  const share = paths.settled / after.wallets;
  const codeShare = formatPercent(paths.settled, after.wallets, 1);
  const modelShare = formatPercent(after.reviewedByModel, after.wallets, 1);
  const inner = tenth(LEFT + STREAM * share);
  const outer = LEFT + STREAM;
  const farInner = tenth(inner + DETOUR);
  const farOuter = outer + DETOUR;
  const codeLanes = lanes(LEFT + 6, inner - 6, 6);
  const modelLanes = lanes(inner + 6, outer - 6, 3);
  const loop = `M${farInner} 336C${farInner - 20} 336 ${farInner - 30} 350 ${farInner - 30} 366L${farInner - 30} 384C${farInner - 30} 400 ${farInner - 20} 414 ${farInner} 414`;

  const summary = `Of ${formatInt(after.wallets)} claim wallets, the code step settled ${formatInt(paths.settled)} with no model called. ${formatInt(after.reviewedByModel)} went on to a model: ${formatInt(paths.reviewHold)} to the hold review and ${formatInt(paths.reviewReward)} to the reward review. Every answer passed the final code checks.`;

  const stats = [
    {
      value: formatInt(paths.settled),
      label: 'settled by code, with no model called',
      note: `${fixedChecks.name} work out the start and the ceiling, and write the reason from the wallet's own numbers.`,
      model: false,
    },
    {
      value: formatInt(after.reviewedByModel),
      label: 'read by a small model',
      note: `${formatInt(paths.reviewHold)} hold reviews and ${formatInt(paths.reviewReward)} reward reviews on ${holdReview.runsOn}. ${weighContested.runsOn} weighs a wallet only when the evidence points both ways.`,
      model: true,
    },
    {
      value: formatUsdCents(after.spentCents),
      label: 'of SERV credit for the whole list, realised',
      note: `The first run sent every wallet to a model and cost ${formatUsdCents(before.spentCents)}.`,
      model: false,
    },
  ];

  return (
    <section id="split" className={shared.section} aria-labelledby="split-title">
      <div className={`${shared.inner} ${styles.grid}`}>
        <div className={styles.text}>
          <motion.p className={`${shared.label} ${shared.reveal}`} {...reveal(0)}>
            <Drop width={8} className={shared.labelMark} />
            GRAPH SHARDING
          </motion.p>
          <motion.h2 id="split-title" className={`${shared.heading} ${styles.heading} ${shared.reveal}`} {...reveal(1)}>
            {codeShare} of wallets never reach a model.
          </motion.h2>
          <motion.div className={shared.reveal} {...reveal(2)}>
            <p className={shared.body}>
              Thuli screens each wallet on a graph of six steps on SERV Reasoning. Code goes first. It settles every wallet whose outcome no judgement
              could change.
            </p>
            <p className={shared.body}>
              A wallet goes on to a small model only when its links leave something to judge. Code checks every answer before it leaves the graph.
            </p>
          </motion.div>

          <dl className={styles.stats}>
            {stats.map((item, index) => (
              <motion.div key={item.label} className={`${styles.stat} ${shared.reveal}`} {...reveal(index)}>
                <dt className={`${styles.statValue} ${item.model ? styles.statValueModel : ''}`}>{item.value}</dt>
                <dd className={styles.statText}>
                  <span className={styles.statLabel}>{item.label}</span>
                  <span className={styles.statNote}>{item.note}</span>
                </dd>
              </motion.div>
            ))}
          </dl>

          <div className={styles.links}>
            <Link href="/docs/graph-sharding" className={shared.link}>
              <span className={shared.linkLabel}>How the graph is split</span>
              <svg className={shared.linkArrow} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M1 6h9M6.5 2.5L10 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </Link>
            <Link href="/replay" className={shared.link}>
              <span className={shared.linkLabel}>Open a wallet and see its path</span>
              <svg className={shared.linkArrow} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M1 6h9M6.5 2.5L10 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </Link>
          </div>
        </div>

        <motion.figure className={`${styles.stage} ${shared.reveal}`} {...reveal(1)}>
          <svg className={styles.svg} viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={summary}>
            <defs>
              <linearGradient id="split-pour" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={INK} stopOpacity="0" />
                <stop offset="0.5" stopColor={INK} stopOpacity="0.07" />
              </linearGradient>
              <linearGradient id="split-drain" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0.3" stopColor={INK} stopOpacity="0.07" />
                <stop offset="1" stopColor={INK} stopOpacity="0" />
              </linearGradient>
            </defs>

            <rect x={LEFT} y={TOP} width={STREAM} height={SPLIT_Y - TOP} fill="url(#split-pour)" />
            <rect className={styles.bandCode} x={LEFT} y={SPLIT_Y} width={tenth(inner - LEFT - 2)} height={JOIN_Y - SPLIT_Y} />
            <path className={styles.bandModel} d={`M${inner} ${SPLIT_Y}${outAndBack(inner)}L${outer} ${JOIN_Y}${backAndIn(outer)}Z`} />
            <rect x={LEFT} y={JOIN_Y} width={STREAM} height={BOTTOM - JOIN_Y} fill="url(#split-drain)" />

            <path className={styles.edgeModel} d={`M${inner} ${SPLIT_Y}${outAndBack(inner)}`} />
            <path className={styles.edgeModel} d={`M${outer} ${SPLIT_Y}${outAndBack(outer)}`} />
            <path className={styles.hair} d={`M${farOuter - 1} ${OUT_Y + 8}L${farOuter - 1} ${IN_Y - 8}`} />
            <path className={styles.hair} d={loop} />
            <circle className={styles.node} cx={farInner - 30} cy={375} r={4} />

            <g className={styles.moving} aria-hidden="true">
              {codeLanes.flatMap((x, lane) =>
                [0, 1].map((turn) => (
                  <path key={`code-${x}-${turn}`} className={styles.drop} d={DROP_PATH} opacity="0">
                    <animateMotion dur="6.4s" begin={`-${tenth(lane * 1.7 + turn * 3.2)}s`} repeatCount="indefinite" path={straightLane(x)} />
                    <animate attributeName="opacity" values="0;0.9;0.9;0" keyTimes="0;0.08;0.9;1" dur="6.4s" begin={`-${tenth(lane * 1.7 + turn * 3.2)}s`} repeatCount="indefinite" />
                  </path>
                )),
              )}
              {modelLanes.flatMap((x, lane) =>
                [0, 1].map((turn) => (
                  <path key={`model-${x}-${turn}`} d={DROP_PATH} fill={INK} opacity="0">
                    <animateMotion dur="10s" begin={`-${tenth(lane * 2.3 + turn * 5)}s`} repeatCount="indefinite" path={modelLane(x)} />
                    <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.06;0.92;1" dur="10s" begin={`-${tenth(lane * 2.3 + turn * 5)}s`} repeatCount="indefinite" />
                    <animate attributeName="fill" values={TURNS_GOLD} keyTimes={TURNS_GOLD_AT} dur="10s" begin={`-${tenth(lane * 2.3 + turn * 5)}s`} repeatCount="indefinite" />
                  </path>
                )),
              )}
              <path className={styles.dropModel} d={DROP_PATH} opacity="0">
                <animateMotion id="split-weigh" dur="2.8s" begin="3s;split-weigh.end+7s" path={loop} />
                <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.15;0.85;1" dur="2.8s" begin="split-weigh.begin" />
              </path>
            </g>
            <g className={styles.still} aria-hidden="true">
              {codeLanes.flatMap((x, lane) =>
                [0, 1].map((turn) => (
                  <path key={`code-still-${x}-${turn}`} className={styles.drop} d={DROP_PATH} transform={`translate(${x} ${170 + ((lane * 97) % 150) + turn * 190})`} />
                )),
              )}
              {modelLanes.flatMap((x, lane) =>
                [0, 1].map((turn) => (
                  <path key={`model-still-${x}-${turn}`} className={styles.dropModel} d={DROP_PATH} transform={`translate(${tenth(x + DETOUR)} ${290 + lane * 34 + turn * 110})`} />
                )),
              )}
            </g>

            <rect className={styles.gate} x={LEFT - 6} y={GATE_Y.fixed} width={STREAM + 12} height={3} rx={1.5} />
            <rect className={styles.gateModel} x={farInner - 6} y={GATE_Y.review} width={tenth(outer - inner + 12)} height={3} rx={1.5} />
            <rect className={styles.gateModel} x={farInner - 6} y={GATE_Y.write} width={tenth(outer - inner + 12)} height={3} rx={1.5} />
            <rect className={styles.gate} x={LEFT - 6} y={GATE_Y.final} width={STREAM + 12} height={3} rx={1.5} />
            <path className={styles.leader} d={`M${farInner - 10} 303L${farOuter - 1} 303`} />
            <circle className={styles.leaderDot} cx={farOuter - 1} cy={303} r={2.5} />

            <g aria-hidden="true">
              <text className={styles.tagSoft} x={LEFT} y={16}>
                {formatInt(after.wallets)} CLAIM WALLETS
              </text>

              <text className={styles.tag} x={outer + 16} y={GATE_Y.fixed + 1}>
                {fixedChecks.name.toUpperCase()}
              </text>
              <text className={styles.tagSoft} x={outer + 16} y={GATE_Y.fixed + 15}>
                {fixedChecks.runsOn.toUpperCase()} · EVERY WALLET
              </text>

              <text className={`${styles.tag} ${styles.end}`} x={farInner - 14} y={GATE_Y.review - 2}>
                {holdReview.name.toUpperCase()}
              </text>
              <text className={`${styles.tagSoft} ${styles.end}`} x={farInner - 14} y={GATE_Y.review + 12}>
                {holdReview.runsOn.toUpperCase()} · {formatInt(paths.reviewHold)}
              </text>

              <text className={`${styles.tag} ${styles.end}`} x={farInner - 14} y={299}>
                {rewardReview.name.toUpperCase()}
              </text>
              <text className={`${styles.tagSoft} ${styles.end}`} x={farInner - 14} y={313}>
                {rewardReview.runsOn.toUpperCase()} · {formatInt(paths.reviewReward)}
              </text>

              <text className={`${styles.tag} ${styles.end}`} x={farInner - 42} y={372}>
                WEIGH
              </text>
              <text className={`${styles.tagSoft} ${styles.end}`} x={farInner - 42} y={386}>
                {weighContested.runsOn.toUpperCase()}
              </text>
              <text className={`${styles.tagSoft} ${styles.end}`} x={farInner - 42} y={399}>
                IF CONTESTED
              </text>

              <text className={`${styles.tag} ${styles.end}`} x={farInner - 14} y={GATE_Y.write - 2}>
                {writeReason.name.toUpperCase()}
              </text>
              <text className={`${styles.tagSoft} ${styles.end}`} x={farInner - 14} y={GATE_Y.write + 12}>
                {writeReason.runsOn.toUpperCase()}
              </text>

              <text className={styles.tag} x={outer + 16} y={GATE_Y.final + 1}>
                {finalChecks.name.toUpperCase()}
              </text>
              <text className={styles.tagSoft} x={outer + 16} y={GATE_Y.final + 15}>
                {finalChecks.runsOn.toUpperCase()} · EVERY ANSWER
              </text>

              <text className={`${styles.share} ${styles.middle}`} x={tenth((LEFT + inner) / 2)} y={348}>
                {codeShare}
              </text>
              <text className={`${styles.tagSoft} ${styles.middle} ${styles.onBand}`} x={tenth((LEFT + inner) / 2)} y={368}>
                SETTLED BY CODE
              </text>
              <text className={`${styles.tagSoft} ${styles.middle} ${styles.onBand}`} x={tenth((LEFT + inner) / 2)} y={381}>
                NO MODEL CALLED
              </text>
              <text className={`${styles.shareModel} ${styles.middle}`} x={tenth((farInner + farOuter) / 2)} y={236}>
                {modelShare}
              </text>
            </g>
          </svg>
          <figcaption className={styles.caption}>
            From the ROBO replay. Each band is as wide as its share of the {formatInt(after.wallets)} wallets. The reward review line is drawn wider
            than its share so it can be seen.
          </figcaption>
        </motion.figure>
      </div>
    </section>
  );
}
