import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconEye, IconEyeOff, IconRefreshCw } from '@/components/ui/icons';
import { useCountUp } from '@/hooks/motion';
import styles from './QuotaHeader.module.scss';

export type QuotaHeaderProps = {
  totalCount: number;
  loadedCount: number;
  attentionCount: number;
  refreshing: boolean;
  disableControls: boolean;
  onRefreshAll: () => void;
  /** Extra meta items (routing strategy, session affinity), each preceded by a dot. */
  extraMeta?: ReactNode[];
  showEmails: boolean;
  onToggleEmails: () => void;
};

/**
 * Quota page header: title, a mono telemetry meta line and the ink pill "Refresh all".
 * Same vocabulary as the credential library header (no eyebrow; the cursor mark sits at
 * the start of the meta line).
 *
 * Entrance: the `data-reveal` blocks are orchestrated by the page shell's useRevealGroup
 * (title 0ms, meta 70ms, actions 140ms, tabs 210ms).
 */
export function QuotaHeader(props: QuotaHeaderProps) {
  const {
    totalCount,
    loadedCount,
    attentionCount,
    refreshing,
    disableControls,
    onRefreshAll,
    extraMeta = [],
    showEmails,
    onToggleEmails,
  } = props;
  const { t } = useTranslation();
  // While batch results land one by one, "loaded" is the only number that counts up.
  const displayLoadedCount = useCountUp(loadedCount);
  const dot = (
    <span className={styles.metaDot} aria-hidden="true">
      ·
    </span>
  );

  return (
    <header className={styles.header}>
      <div className={styles.copy}>
        <h1 className={styles.title} data-reveal>
          {t('quota_management.title')}
        </h1>
        <p className={styles.meta} data-reveal>
          <span className={styles.metaTotal}>
            {t('quota_management.meta_credentials', { count: totalCount })}
          </span>
          {dot}
          <span className={loadedCount > 0 ? styles.metaLoaded : styles.metaMuted}>
            {t('quota_management.meta_loaded', { count: displayLoadedCount })}
          </span>
          {attentionCount > 0 && (
            <>
              {dot}
              <span className={styles.metaAttention}>
                {t('quota_management.meta_attention', { count: attentionCount })}
              </span>
            </>
          )}
          {extraMeta.map((item, index) => (
            <span key={index} className={styles.metaGroup}>
              {dot}
              {item}
            </span>
          ))}
        </p>
      </div>
      <div className={styles.actions} data-reveal>
        <button
          type="button"
          className={styles.secondaryAction}
          aria-pressed={showEmails}
          onClick={onToggleEmails}
        >
          {showEmails ? <IconEyeOff size={14} /> : <IconEye size={14} />}
          {t('quota_pool.overview_show_emails')}
        </button>
        <button
          type="button"
          className={styles.primaryAction}
          onClick={onRefreshAll}
          disabled={disableControls || refreshing}
        >
          <IconRefreshCw size={14} className={refreshing ? styles.spinning : undefined} />
          {t('quota_management.refresh_all_credentials')}
        </button>
      </div>
    </header>
  );
}
