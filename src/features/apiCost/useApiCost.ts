/**
 * API cost report (`GET /observability/usage/cost`) and its selected range. Read-only;
 * never touches the usage queue.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiClient } from '@/services/api/client';
import { apiCostApi } from '@/services/api/apiCost';
import type { ApiCostReport } from '@/types/apiCost';
import { windowStartMs, type RangeDays } from './aggregate';

/** The backend defaults `since` to 30 days back; only ask explicitly for longer ranges. */
const DEFAULT_SPAN_DAYS = 30;
const MAX_RANGE_DAYS: RangeDays = 90;

export type CostLoadStatus = 'loading' | 'ok' | 'missing' | 'error';

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

export function useApiCost(connected: boolean) {
  const { t } = useTranslation();
  const [report, setReport] = useState<ApiCostReport | null>(null);
  const [status, setStatus] = useState<CostLoadStatus>('loading');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [rangeDays, setRangeDays] = useState<RangeDays>(30);
  const requestRef = useRef(0);
  /** Explicit `since` once a range beyond the default span was selected; null = default. */
  const sinceRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    const revision = apiClient.getConnectionRevision();
    const isCurrent = () =>
      requestId === requestRef.current && revision === apiClient.getConnectionRevision();
    if (!connected) {
      setReport(null);
      setStatus('loading');
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      let result = await apiCostApi.getUsageCost(sinceRef.current, isCurrent);
      if (!isCurrent()) return;
      if (result && result.buckets.length === 0 && sinceRef.current === null) {
        // Nothing in the default window: look at the longest range before showing the empty
        // state, so usage retained from 31-90 days ago stays reachable.
        sinceRef.current = windowStartMs(Date.now(), MAX_RANGE_DAYS);
        result = await apiCostApi.getUsageCost(sinceRef.current, isCurrent);
        if (!isCurrent()) return;
        if (result && result.buckets.length > 0) setRangeDays(MAX_RANGE_DAYS);
      }
      setReport(result);
      setStatus(result === null ? 'missing' : 'ok');
      setError('');
    } catch (err: unknown) {
      if (!isCurrent()) return;
      setStatus('error');
      setError(errorMessage(err, t('common.unknown_error')));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connected, t]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const changeRange = useCallback(
    (days: RangeDays) => {
      setRangeDays(days);
      if (days <= DEFAULT_SPAN_DAYS) return;
      const sinceMs = windowStartMs(Date.now(), days);
      if (sinceRef.current !== null && sinceRef.current <= sinceMs) return;
      sinceRef.current = sinceMs;
      void load();
    },
    [load]
  );

  return { report, status, loading, error, rangeDays, changeRange, load };
}
