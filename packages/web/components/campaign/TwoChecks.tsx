import { APPEAL_COPY, twoChecksWords, type AppealTone, type AppealView } from '@/lib/campaign';
import { Drop } from '../Drop';
import styles from './campaign.module.css';

export const TONE_CLASS: Record<AppealTone, string> = {
  hold: styles.toneHold ?? '',
  partial: styles.tonePartial ?? '',
  full: styles.toneFull ?? '',
  quiet: styles.toneQuiet ?? '',
};

/** One line for the two checks together, with a drop in the colour of each. Nothing until both have answered. */
export function TwoChecks({ appeal, className = '' }: { appeal: AppealView; className?: string }) {
  const words = twoChecksWords(appeal);
  if (words === null) return null;
  return (
    <div className={`${styles.twoChecks} ${className}`} data-two-checks>
      <span className={styles.twoDrops} aria-hidden="true">
        <Drop width={8} className={TONE_CLASS[words.tones[0]]} />
        <Drop width={8} className={TONE_CLASS[words.tones[1]]} />
      </span>
      <span className={styles.appealLabel}>{APPEAL_COPY.twoChecksLabel}</span>
      <span className={styles.twoWords} data-two-checks-words>
        {words.text}
      </span>
    </div>
  );
}
