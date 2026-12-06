/**
 * Passive quota: the proxy records Codex and Claude rate-limit windows from every
 * upstream response and lists them as `quota_windows` in `GET /credentials`.
 * Cards show those snapshots without any upstream call, so quota stays current
 * while the page polls the credential list; the full upstream fetch stays a click.
 */

import type { TFunction } from 'i18next';
import type {
  AuthFileItem,
  ClaudeQuotaState,
  ClaudeUsagePayload,
  CodexQuotaState,
  CodexUsageWindow,
} from '@/types';
import type { QuotaWindow } from '@/types/quotaPool';
import { normalizePlanType, resolveCodexPlanType } from '@/utils/quota';
import { parseTimestampMs } from '@/utils/timestamp';
import { buildClaudeQuotaWindows } from './providers/claude/data';
import { buildCodexQuotaWindows } from './providers/codex/data';
import type { QuotaCardState } from './providers';
import type { QuotaProviderType } from './providers/types';

type PassiveWindow = { id: string };

const readSnapshot = (file: AuthFileItem) => {
  const quota = file.quota;
  if (!quota || typeof quota !== 'object') return null;
  const record = quota as Record<string, unknown>;
  const observedAtMs = parseTimestampMs(record.observed_at);
  if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) return null;
  const signals =
    record.signals && typeof record.signals === 'object'
      ? (record.signals as Record<string, unknown>)
      : {};
  return { observedAtMs, signals };
};

/**
 * A window that rolled over after the snapshot starts empty; its next reset is unknown.
 * Percentages are rounded to drop float noise such as 0.55 * 100 = 55.00000000000001.
 */
const currentWindow = (window: QuotaWindow, nowMs: number): QuotaWindow =>
  window.resetAtMs !== null && window.resetAtMs <= nowMs
    ? { ...window, usedPercent: 0, resetAtMs: null }
    : {
        ...window,
        usedPercent:
          window.usedPercent === null ? null : Math.round(window.usedPercent * 100) / 100,
      };

const codexUsageWindow = (window: QuotaWindow): CodexUsageWindow => ({
  ...(window.usedPercent !== null ? { used_percent: window.usedPercent } : {}),
  ...(window.windowMinutes !== null ? { limit_window_seconds: window.windowMinutes * 60 } : {}),
  ...(window.resetAtMs !== null ? { reset_at: Math.floor(window.resetAtMs / 1000) } : {}),
});

/** Maps proxy window names ("5h", "7d", "7d_opus") to Claude usage payload keys. */
const claudeUsageKey = (name: string): string | null => {
  if (name === '5h') return 'five_hour';
  if (name === '7d') return 'seven_day';
  if (name.startsWith('7d_')) return `seven_day_${name.slice(3)}`;
  return null;
};

const buildPassiveWindows = (
  type: 'codex' | 'claude',
  windows: QuotaWindow[],
  t: TFunction
): PassiveWindow[] => {
  if (type === 'codex') {
    const byName = new Map(windows.map((window) => [window.name, window]));
    const primary = byName.get('primary');
    const secondary = byName.get('secondary');
    return buildCodexQuotaWindows(
      {
        rate_limit: {
          primary_window: primary ? codexUsageWindow(primary) : null,
          secondary_window: secondary ? codexUsageWindow(secondary) : null,
        },
      },
      t
    );
  }
  const payload: ClaudeUsagePayload = {};
  windows.forEach((window) => {
    const key = claudeUsageKey(window.name);
    if (!key) return;
    payload[key] = {
      utilization: window.usedPercent,
      resets_at: window.resetAtMs !== null ? new Date(window.resetAtMs).toISOString() : null,
    };
  });
  return buildClaudeQuotaWindows(payload, t);
};

const mergeWindows = <T extends PassiveWindow>(stored: T[], passive: T[]): T[] => {
  const byId = new Map(passive.map((window) => [window.id, window]));
  const merged = stored.map((window) => byId.get(window.id) ?? window);
  const storedIds = new Set(stored.map((window) => window.id));
  return [...merged, ...passive.filter((window) => !storedIds.has(window.id))];
};

/**
 * Returns the card state with the credential's passive snapshot applied when it is
 * newer than the stored state. Loading and error states, other providers, and
 * credentials without a snapshot keep the stored state unchanged.
 */
export function withPassiveQuota(
  type: QuotaProviderType,
  stored: QuotaCardState | undefined,
  file: AuthFileItem,
  t: TFunction,
  nowMs: number
): QuotaCardState | undefined {
  if (type !== 'codex' && type !== 'claude') return stored;
  if (stored && stored.status !== 'idle' && stored.status !== 'success') return stored;
  const snapshot = readSnapshot(file);
  if (!snapshot || !file.quotaWindows?.length) return stored;

  const previous =
    stored?.status === 'success'
      ? (stored as (CodexQuotaState | ClaudeQuotaState) & QuotaCardState)
      : null;
  const previousObservedMs = previous ? parseTimestampMs(previous.observedAt) : Number.NaN;
  if (Number.isFinite(previousObservedMs) && previousObservedMs >= snapshot.observedAtMs) {
    return stored;
  }

  const windows = buildPassiveWindows(
    type,
    file.quotaWindows.map((window) => currentWindow(window, nowMs)),
    t
  );
  if (windows.length === 0) return stored;
  const observedAt = new Date(snapshot.observedAtMs).toISOString();

  if (previous) {
    const merged = {
      ...previous,
      windows: mergeWindows(previous.windows as PassiveWindow[], windows),
      observedAt,
      ...(type === 'claude' ? { stale: false } : {}),
    };
    return merged;
  }
  if (type === 'codex') {
    const state: CodexQuotaState = {
      status: 'success',
      windows: windows as CodexQuotaState['windows'],
      planType:
        normalizePlanType(snapshot.signals['X-Codex-Plan-Type']) ?? resolveCodexPlanType(file),
      observedAt,
    };
    return state;
  }
  const state: ClaudeQuotaState = {
    status: 'success',
    windows: windows as ClaudeQuotaState['windows'],
    observedAt,
    stale: false,
  };
  return state;
}
