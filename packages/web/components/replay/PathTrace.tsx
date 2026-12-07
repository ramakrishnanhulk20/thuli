import type { CSSProperties } from 'react';
import { isScreenPath, tracePath, type StepState } from '@/lib/graph/steps';
import { Drop } from '../Drop';
import styles from './pathTrace.module.css';

const STATE_WORDS: Record<StepState, string> = { ran: 'Ran', skipped: 'Not run', unnamed: 'Not named' };

/** The six steps of the screening graph, marked for the path one wallet's answer names. Nothing for an answer that names none. */
export function PathTrace({ path }: { path: string | null }) {
  if (!isScreenPath(path)) return null;
  const steps = tracePath(path);
  const models = steps.filter((item) => item.state === 'ran' && item.step.usesModel);
  const headline =
    models.length === 0
      ? 'Settled by code. No model was called for this wallet.'
      : `${models.length} model steps ran: ${models.map((item) => `${item.step.name.toLowerCase()} on ${item.step.runsOn}`).join(' and ')}.`;

  return (
    <div className={styles.trace} data-path={path}>
      <p className={styles.headline} data-path-headline>
        {headline}
      </p>
      <ol className={styles.steps}>
        {steps.map(({ step, state, note }, index) => (
          <li
            key={step.id}
            className={`${styles.step} ${styles[state]} ${step.usesModel ? styles.model : ''}`}
            style={{ '--i': index } as CSSProperties}
            data-step={step.id}
            data-state={state}
          >
            <span className={styles.mark} aria-hidden="true">
              <Drop width={9} />
            </span>
            <div className={styles.stepHead}>
              <span className={styles.stepName}>{step.name}</span>
              <span className={styles.runsOn}>{step.runsOn}</span>
              <span className={styles.state}>{STATE_WORDS[state]}</span>
            </div>
            <p className={styles.note}>{note}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
