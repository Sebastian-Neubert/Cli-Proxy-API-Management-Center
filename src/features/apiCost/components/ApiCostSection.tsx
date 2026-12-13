/**
 * API cost section of the quota page: what the proxied traffic would cost at public API
 * list prices, computed by the proxy like ccusage from LiteLLM prices. Loading, missing
 * and empty states wrap the overview.
 */

import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import type { ResolvedTheme } from '@/types/quota';
import type { ApiCostReport } from '@/types/apiCost';
import type { RangeDays } from '../aggregate';
import type { CostLoadStatus } from '../useApiCost';
import { ApiCostOverview } from './ApiCostOverview';
import styles from '../ApiCostPage.module.scss';

export interface ApiCostSectionProps {
  report: ApiCostReport | null;
  status: CostLoadStatus;
  loading: boolean;
  error: string;
  rangeDays: RangeDays;
  onRangeChange: (days: RangeDays) => void;
  nowMs: number;
  resolvedTheme: ResolvedTheme;
  showEmails: boolean;
}

export function ApiCostSection({
  report,
  status,
  loading,
  error,
  rangeDays,
  onRangeChange,
  nowMs,
  resolvedTheme,
  showEmails,
}: ApiCostSectionProps) {
  const { t } = useTranslation();

  return (
    <>
      {status === 'missing' && <p className={styles.note}>{t('api_cost.missing')}</p>}
      {status === 'error' && (
        <div className={styles.errorBanner} role="alert">
          {t('api_cost.load_error', { message: error })}
        </div>
      )}

      {report === null ? (
        status === 'loading' || (loading && status !== 'missing') ? (
          <div className={styles.overview} aria-hidden="true">
            <Skeleton height={96} rounded={14} />
            <Skeleton height={280} rounded={14} />
          </div>
        ) : null
      ) : report.buckets.length === 0 ? (
        <EmptyState
          title={t('api_cost.empty_title')}
          description={t('api_cost.empty_desc', { days: report.retentionDays ?? 90 })}
        />
      ) : (
        <ApiCostOverview
          report={report}
          nowMs={nowMs}
          rangeDays={rangeDays}
          onRangeChange={onRangeChange}
          resolvedTheme={resolvedTheme}
          showEmails={showEmails}
        />
      )}
    </>
  );
}
