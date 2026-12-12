/**
 * Routing preference and quota history for the pool section. The credential list itself
 * belongs to the quota page, which shares it with the card workbench.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiClient } from '@/services/api/client';
import { quotaPoolApi } from '@/services/api/quotaPool';
import type { QuotaHistory, RoutingPreference } from '@/types/quotaPool';
import { DAY_MS } from '@/utils/time/durations';
import type { HistoryStatus } from './components/PoolOverview';

/** The backend defaults `since` to 14 days back; only ask explicitly for older data. */
const DEFAULT_HISTORY_SPAN_MS = 14 * DAY_MS;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

export function usePoolData(connected: boolean) {
  const { t } = useTranslation();
  const [preference, setPreference] = useState<RoutingPreference | null>(null);
  const [preferenceMissing, setPreferenceMissing] = useState(false);
  const [preferenceError, setPreferenceError] = useState('');
  const [history, setHistory] = useState<QuotaHistory | null>(null);
  const [historyStatus, setHistoryStatus] = useState<HistoryStatus>('loading');
  const [historyError, setHistoryError] = useState('');
  const preferenceRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  /** Explicit `since` once the user navigated beyond the default span; null = default. */
  const historySinceRef = useRef<number | null>(null);

  const loadHistory = useCallback(async () => {
    const requestId = ++historyRequestRef.current;
    const revision = apiClient.getConnectionRevision();
    const isCurrent = () =>
      requestId === historyRequestRef.current && revision === apiClient.getConnectionRevision();
    if (!connected) {
      setHistory(null);
      setHistoryStatus('loading');
      return;
    }
    try {
      const result = await quotaPoolApi.getQuotaHistory(historySinceRef.current);
      if (!isCurrent()) return;
      setHistory(result);
      setHistoryStatus(result === null ? 'missing' : 'ok');
      setHistoryError('');
    } catch (err: unknown) {
      if (!isCurrent()) return;
      setHistory(null);
      setHistoryStatus('error');
      setHistoryError(errorMessage(err, t('common.unknown_error')));
    }
  }, [connected, t]);

  const loadPreference = useCallback(async () => {
    const requestId = ++preferenceRequestRef.current;
    const revision = apiClient.getConnectionRevision();
    const isCurrent = () =>
      requestId === preferenceRequestRef.current && revision === apiClient.getConnectionRevision();
    if (!connected) {
      setPreference(null);
      return;
    }
    try {
      const result = await quotaPoolApi.getRoutingPreference();
      if (!isCurrent()) return;
      setPreference(result);
      setPreferenceMissing(result === null);
      setPreferenceError('');
    } catch (err: unknown) {
      if (!isCurrent()) return;
      setPreference(null);
      setPreferenceMissing(false);
      setPreferenceError(errorMessage(err, t('common.unknown_error')));
    }
  }, [connected, t]);

  const load = useCallback(async () => {
    await Promise.all([loadPreference(), loadHistory()]);
  }, [loadPreference, loadHistory]);

  const needHistorySince = useCallback(
    (sinceMs: number) => {
      const loadedSince = historySinceRef.current ?? Date.now() - DEFAULT_HISTORY_SPAN_MS;
      if (sinceMs >= loadedSince) return;
      historySinceRef.current = sinceMs;
      void loadHistory();
    },
    [loadHistory]
  );

  useEffect(() => {
    void load();
    return () => {
      preferenceRequestRef.current += 1;
      historyRequestRef.current += 1;
    };
  }, [load]);

  return {
    preference,
    preferenceMissing,
    preferenceError,
    history,
    historyStatus,
    historyError,
    load,
    loadPreference,
    needHistorySince,
  };
}
