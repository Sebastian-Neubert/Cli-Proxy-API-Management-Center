import { describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { TFunction } from 'i18next';
import { passiveCodexResets, withPassiveQuota } from '@/features/quota/passiveQuota';
import type { AuthFileItem, ClaudeQuotaState, CodexQuotaState } from '@/types';
import { authFilesApi } from '@/services/api/authFiles';
import { apiClient } from '@/services/api/client';
import { normalizeBankedResets, normalizeQuotaWindows } from '@/services/api/quotaPool';

const t = ((key: string) => key) as TFunction;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const OBSERVED = '2026-12-06T11:58:00Z';
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const HOUR = 3_600_000;

const credential = (
  type: string,
  quotaWindows: unknown[],
  signals: Record<string, string> = {}
): AuthFileItem => ({
  name: `${type}-a.json`,
  type,
  quota: { observed_at: OBSERVED, signals },
  quotaWindows: normalizeQuotaWindows(quotaWindows),
});

const codexFile = credential(
  'codex',
  [
    { name: 'primary', window_minutes: 300, reset_at: iso(2 * HOUR), used_percent: 12 },
    { name: 'secondary', window_minutes: 10080, reset_at: iso(72 * HOUR), used_percent: 47 },
  ],
  { 'X-Codex-Plan-Type': 'pro' }
);

const claudeFile = credential('claude', [
  { name: '5h', window_minutes: 300, reset_at: iso(HOUR), used_percent: 30, status: 'allowed' },
  // The proxy scales Claude utilization 0.55 by 100 in floating point.
  { name: '7d', window_minutes: 10080, reset_at: iso(48 * HOUR), used_percent: 55.00000000000001 },
  { name: '7d_opus', window_minutes: 10080, reset_at: iso(48 * HOUR), used_percent: 5 },
]);

describe('withPassiveQuota', () => {
  test('builds Codex card windows from a snapshot without a manual fetch', () => {
    const state = withPassiveQuota('codex', undefined, codexFile, t, NOW) as CodexQuotaState;
    expect(state.status).toBe('success');
    expect(state.planType).toBe('pro');
    expect(state.observedAt).toBe(new Date(OBSERVED).toISOString());
    expect(state.windows.map((w) => [w.id, w.usedPercent, w.periodHours, w.resetAtMs])).toEqual([
      ['five-hour', 12, 5, NOW + 2 * HOUR],
      ['weekly', 47, 168, NOW + 72 * HOUR],
    ]);
  });

  test('builds Claude card windows from proxy window names', () => {
    const state = withPassiveQuota('claude', undefined, claudeFile, t, NOW) as ClaudeQuotaState;
    expect(state.status).toBe('success');
    expect(state.windows.map((w) => [w.id, w.usedPercent, w.resetAtMs])).toEqual([
      ['five-hour', 30, NOW + HOUR],
      ['seven-day', 55, NOW + 48 * HOUR],
      ['seven-day-opus', 5, NOW + 48 * HOUR],
    ]);
  });

  test('shows a window that rolled over since the snapshot as empty with unknown reset', () => {
    const file = credential('codex', [
      { name: 'primary', window_minutes: 300, reset_at: iso(-HOUR), used_percent: 100 },
    ]);
    const state = withPassiveQuota('codex', undefined, file, t, NOW) as CodexQuotaState;
    expect(state.windows[0]).toMatchObject({ id: 'five-hour', usedPercent: 0, resetAtMs: null });
  });

  test('keeps a manual fetch that is newer than the snapshot', () => {
    const stored: CodexQuotaState = {
      status: 'success',
      windows: [],
      observedAt: '2026-12-06T11:59:00Z',
    };
    expect(withPassiveQuota('codex', stored, codexFile, t, NOW)).toBe(stored);
  });

  test('updates matching windows of an older fetch and keeps the rest', () => {
    const stored: CodexQuotaState = {
      status: 'success',
      planType: 'team',
      creditBalance: '7',
      observedAt: '2026-12-06T11:00:00Z',
      windows: [
        { id: 'five-hour', label: 'old', usedPercent: 90, resetLabel: '-' },
        { id: 'code-review-weekly', label: 'review', usedPercent: 3, resetLabel: '-' },
      ],
    };
    const state = withPassiveQuota('codex', stored, codexFile, t, NOW) as CodexQuotaState;
    expect(state.planType).toBe('team');
    expect(state.creditBalance).toBe('7');
    expect(state.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ['five-hour', 12],
      ['code-review-weekly', 3],
      ['weekly', 47],
    ]);
  });

  test('leaves loading, error, other providers and credentials without snapshots alone', () => {
    const loading: CodexQuotaState = { status: 'loading', windows: [] };
    const failed: CodexQuotaState = { status: 'error', windows: [], error: 'boom' };
    expect(withPassiveQuota('codex', loading, codexFile, t, NOW)).toBe(loading);
    expect(withPassiveQuota('codex', failed, codexFile, t, NOW)).toBe(failed);
    expect(withPassiveQuota('kimi', undefined, codexFile, t, NOW)).toBeUndefined();
    const bare: AuthFileItem = { name: 'codex-b.json', type: 'codex' };
    expect(withPassiveQuota('codex', undefined, bare, t, NOW)).toBeUndefined();
  });
});

describe('manual resets the proxy read by itself', () => {
  const credit = (id: string, expiresAt: string) => ({
    id,
    reset_type: 'codex_rate_limits',
    status: 'available',
    granted_at: iso(-HOUR),
    expires_at: expiresAt,
  });
  const codexResets = (observedAt: string, credits: unknown[]) =>
    normalizeBankedResets('codex', {
      observed_at: observedAt,
      auto_use: true,
      payload: { credits, available_count: credits.length },
    });
  const claudeResets = (left: number) =>
    normalizeBankedResets('claude', {
      observed_at: OBSERVED,
      auto_use: true,
      payload: {
        eligible: true,
        grants: [{ id: 'launch', resets_total: 1, resets_left: left, ends_at: iso(HOUR) }],
      },
    });
  const banked = codexResets(OBSERVED, [credit('a', iso(HOUR)), credit('b', iso(3 * HOUR))]);

  test('normalizes the credential field and drops unusable ones', () => {
    expect(banked).toMatchObject({ observedAtMs: Date.parse(OBSERVED), autoUse: true });
    expect(banked?.codex?.credits.map((item) => item.id)).toEqual(['a', 'b']);
    expect(claudeResets(1)?.claude?.grants[0]).toMatchObject({ id: 'launch', resetsLeft: 1 });
    expect(normalizeBankedResets('codex', undefined)).toBeUndefined();
    expect(normalizeBankedResets('codex', { payload: { credits: [] } })).toBeUndefined();
    expect(
      normalizeBankedResets('claude', { observed_at: OBSERVED, payload: { grants: [] } })
    ).toBeUndefined();
    expect(
      normalizeBankedResets('gemini', { observed_at: OBSERVED, payload: { credits: [] } })
    ).toBeUndefined();
  });

  test('notes when the credential list was requested, not when it arrived', async () => {
    const get = spyOn(apiClient, 'get').mockImplementation(async () => {
      setSystemTime(NOW + 500);
      const resets = { observed_at: OBSERVED, payload: { credits: [], available_count: 0 } };
      return { files: [{ name: 'codex-a.json', type: 'codex', banked_resets: resets }] };
    });
    setSystemTime(NOW);
    try {
      const { files } = await authFilesApi.list();
      expect(files[0].bankedResets?.requestedAtMs).toBe(NOW);
    } finally {
      setSystemTime();
      get.mockRestore();
    }
  });

  test('shows Codex resets next to passive windows without a manual fetch', () => {
    const file = { ...codexFile, bankedResets: banked };
    const state = withPassiveQuota('codex', undefined, file, t, NOW) as CodexQuotaState;
    expect(state.windows).toHaveLength(2);
    expect(state.rateLimitResetCreditsAvailableCount).toBe(2);
    expect(state.rateLimitResetCredits?.map((item) => item.id)).toEqual(['a', 'b']);
  });

  test('shows resets of an account that has no windows yet, but never an empty card', () => {
    const idle = { name: 'codex-a.json', type: 'codex' };
    const state = withPassiveQuota('codex', undefined, { ...idle, bankedResets: banked }, t, NOW);
    expect(state).toMatchObject({
      status: 'success',
      windows: [],
      rateLimitResetCreditsAvailableCount: 2,
    });
    const none = { ...idle, bankedResets: codexResets(OBSERVED, []) };
    expect(withPassiveQuota('codex', undefined, none, t, NOW)).toBeUndefined();

    const claude = { name: 'claude-a.json', type: 'claude' };
    const claudeState = (left: number) =>
      withPassiveQuota(
        'claude',
        undefined,
        { ...claude, bankedResets: claudeResets(left) },
        t,
        NOW
      );
    expect(claudeState(1)).toEqual({ status: 'success', windows: [] });
    expect(claudeState(0)).toBeUndefined();
  });

  test('a newer fetch wins unless its own reset read failed', () => {
    const fetched: CodexQuotaState = {
      status: 'success',
      windows: [],
      observedAt: '2026-12-06T11:59:00Z',
      rateLimitResetCreditsAvailableCount: 1,
      rateLimitResetCredits: [
        { id: 'fresh', status: 'available', grantedAt: '', expiresAt: iso(HOUR) },
      ],
    };
    const file = { ...codexFile, bankedResets: banked };
    expect(withPassiveQuota('codex', fetched, file, t, NOW)).toBe(fetched);

    const failed: CodexQuotaState = {
      ...fetched,
      rateLimitResetCreditsAvailableCount: null,
      rateLimitResetCredits: [],
      rateLimitResetCreditsError: 'HTTP 500',
    };
    expect(withPassiveQuota('codex', failed, file, t, NOW)).toMatchObject({
      rateLimitResetCreditsAvailableCount: 2,
      rateLimitResetCreditsError: '',
    });

    const newer = codexResets('2026-12-06T11:59:30Z', [credit('b', iso(3 * HOUR))]);
    expect(
      withPassiveQuota('codex', fetched, { ...codexFile, bankedResets: newer }, t, NOW)
    ).toMatchObject({ rateLimitResetCredits: [{ id: 'b' }] });
  });

  test('keeps loading and failed cards unchanged', () => {
    const file = { ...codexFile, bankedResets: banked };
    const loading: CodexQuotaState = { status: 'loading', windows: [] };
    const failed: CodexQuotaState = { status: 'error', windows: [], error: 'x' };
    expect(withPassiveQuota('codex', loading, file, t, NOW)).toBe(loading);
    expect(withPassiveQuota('codex', failed, file, t, NOW)).toBe(failed);
    // Lanes have no error state of their own, so they keep the known resets.
    expect(passiveCodexResets(failed, file)?.rateLimitResetCredits).toHaveLength(2);
  });
});
