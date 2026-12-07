import { formatInt, formatPercent } from '@/lib/format';
import styles from './hero.module.css';

/** One line under the poster's meta row: how the claim list was screened, as a bar cut by the measured share. */
export function SplitBar({ settled, wallets }: { settled: number; wallets: number }) {
  const read = wallets - settled;
  const codeShare = formatPercent(settled, wallets, 1);
  const modelShare = formatPercent(read, wallets, 1);
  const label = `Screened on a SERV graph: code settled ${formatInt(settled)} of ${formatInt(wallets)} wallets, ${codeShare}, with no model called. A model read the other ${modelShare}. See the split.`;

  return (
    <a href="#split" className={styles.split} aria-label={label}>
      <span className={styles.splitCaption}>SCREENED ON A SERV GRAPH</span>
      <span className={styles.splitTrack} aria-hidden="true">
        <span className={styles.splitCode} style={{ flexGrow: settled }} />
        <span className={styles.splitModel} style={{ flexGrow: read }} />
      </span>
      <span className={styles.splitLegend} aria-hidden="true">
        <span className={styles.splitLegendCode}>{codeShare} CODE</span>
        <span className={styles.splitLegendModel}>{modelShare} MODEL</span>
      </span>
    </a>
  );
}
