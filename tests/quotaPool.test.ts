import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { normalizeAuthFilesResponse } from '@/services/api/authFiles';
import { apiClient } from '@/services/api/client';
import {
  normalizeQuotaReset,
  normalizeQuotaWindows,
  normalizeRoutingPreference,
  normalizeTokenUsage,
  quotaPoolApi,
} from '@/services/api/quotaPool';
import {
  buildPoolAccounts,
  cacheReadShare,
  longWindowOf,
  summarizePool,
  windowLengthParts,
  windowTone,
} from '@/features/quota/pool/logic';
import {
  buildAccountLane,
  laneColumns,
  meterTone,
  placeBarLabel,
  projectWindowBars,
} from '@/features/quota/pool/lanes';
import { PoolLanes, type PoolLanesProps } from '@/features/quota/pool/components/PoolLanes';
import { bankedResetsOf, projectBankedResets } from '@/features/quota/pool/bankedResets';
import type { QuotaWindow } from '@/types/quotaPool';
import type { AuthFilesResponse } from '@/types/authFile';

const NOW = Date.parse('2026-11-13T12:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CLAUDE_A = {
  id: 'claude-a.json',
  auth_index: 'idx-a',
  name: 'claude-a.json',
  type: 'claude',
  provider: 'claude',
  email: 'a@example.com',
  disabled: false,
  quota_windows: [
    {
      name: '5h',
      window_minutes: 300,
      reset_at: '2026-11-13T15:00:00Z',
      status: 'allowed',
      used_percent: 25,
    },
    {
      name: '7d',
      window_minutes: 10080,
      reset_at: '2026-11-15T09:00:00Z',
      status: 'allowed_warning',
      used_percent: 60,
    },
  ],
  quota_reset: {
    reset_at: '2026-11-15T09:00:00Z',
    window: '7d',
    window_minutes: 10080,
    observed_at: '2026-11-13T12:00:00Z',
  },
  token_usage: {
    current_hour: {
      requests: 3,
      failed: 0,
      input_tokens: 120,
      cache_read_tokens: 9000,
      cache_write_tokens: 500,
      output_tokens: 300,
    },
    last_24h: {
      requests: 40,
      failed: 1,
      input_tokens: 1500,
      cache_read_tokens: 120000,
      cache_write_tokens: 8000,
      output_tokens: 4000,
    },
  },
};

const CLAUDE_B = {
  id: 'claude-b.json',
  auth_index: 'idx-b',
  name: 'claude-b.json',
  type: 'claude',
  disabled: true,
};

const CODEX_C = {
  id: 'codex-c.json',
  auth_index: 'idx-c',
  name: 'codex-c.json',
  type: 'codex',
  // Codex reports the weekly window as `primary` here; only the length tells them apart.
  quota_windows: [
    { name: 'primary', window_minutes: 10080, used_percent: 80 },
    { name: 'secondary', window_minutes: 300, reset_at: '2026-11-13T13:00:00Z' },
  ],
};

const LEGACY = { name: 'legacy.json', type: 'claude', auth_index: 'idx-l' };

const PREFERENCE_PAYLOAD = {
  strategy: 'soonest-reset',
  strategy_active: true,
  session_affinity: true,
  session_affinity_rebind_on: 'quota',
  generated_at: '2026-11-13T12:00:00Z',
  providers: [
    {
      provider: 'claude',
      preferred_id: 'claude-a.json',
      candidates: [
        {
          rank: 2,
          id: 'claude-b.json',
          auth_index: 'idx-b',
          name: 'claude-b.json',
          available: false,
          disabled: true,
          preferred: false,
        },
        {
          rank: 1,
          id: 'claude-a.json',
          auth_index: 'idx-a',
          name: 'claude-a.json',
          available: true,
          disabled: false,
          preferred: true,
          email: 'a@example.com',
          reset_at: '2026-11-15T09:00:00Z',
          window: '7d',
        },
      ],
    },
  ],
};

const normalizedFiles = () =>
  normalizeAuthFilesResponse({
    files: [CLAUDE_A, CLAUDE_B, CODEX_C, LEGACY],
  } as unknown as AuthFilesResponse).files;

describe('credential quota fields normalization', () => {
  test('maps quota_windows, quota_reset and token_usage to camelCase fields', () => {
    const file = normalizedFiles().find((item) => item.name === 'claude-a.json');
    expect(file?.quotaWindows).toEqual([
      {
        name: '5h',
        windowMinutes: 300,
        resetAtMs: Date.parse('2026-11-13T15:00:00Z'),
        status: 'allowed',
        usedPercent: 25,
      },
      {
        name: '7d',
        windowMinutes: 10080,
        resetAtMs: Date.parse('2026-11-15T09:00:00Z'),
        status: 'allowed_warning',
        usedPercent: 60,
      },
    ]);
    expect(file?.quotaReset).toEqual({
      resetAtMs: Date.parse('2026-11-15T09:00:00Z'),
      window: '7d',
      windowMinutes: 10080,
      observedAtMs: NOW,
    });
    expect(file?.tokenUsage?.last24h).toEqual({
      requests: 40,
      failed: 1,
      inputTokens: 1500,
      cacheReadTokens: 120000,
      cacheWriteTokens: 8000,
      outputTokens: 4000,
    });
  });

  test('legacy entries without the new fields stay unchanged', () => {
    const file = normalizedFiles().find((item) => item.name === 'legacy.json');
    expect(file?.quotaWindows).toBeUndefined();
    expect(file?.quotaReset).toBeUndefined();
    expect(file?.tokenUsage).toBeUndefined();
  });

  test('missing window fields normalize to null or empty', () => {
    expect(normalizeQuotaWindows([{ name: 'secondary' }, 'junk', {}])).toEqual([
      { name: 'secondary', windowMinutes: null, resetAtMs: null, status: '', usedPercent: null },
    ]);
    expect(normalizeQuotaWindows([{ name: '5h', used_percent: 140 }])?.[0].usedPercent).toBe(100);
    expect(normalizeQuotaWindows([])).toBeUndefined();
    expect(normalizeQuotaWindows(null)).toBeUndefined();
  });

  test('quota_reset without a usable instant is unknown', () => {
    expect(normalizeQuotaReset({ window: '7d' })).toBeUndefined();
    expect(normalizeQuotaReset({ reset_at: '0001-01-01T00:00:00Z' })).toBeUndefined();
    expect(normalizeQuotaReset('2026-11-15T09:00:00Z')).toBeUndefined();
  });

  test('token_usage fills missing buckets with zero', () => {
    expect(normalizeTokenUsage({ last_24h: { requests: '5', input_tokens: -3 } })).toEqual({
      currentHour: {
        requests: 0,
        failed: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      last24h: {
        requests: 5,
        failed: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
    });
    expect(normalizeTokenUsage({})).toBeUndefined();
  });
});

describe('routing preference normalization', () => {
  test('sorts candidates by rank and keeps preferred consistent with preferred_id', () => {
    const preference = normalizeRoutingPreference(PREFERENCE_PAYLOAD);
    expect(preference.strategy).toBe('soonest-reset');
    expect(preference.strategyActive).toBe(true);
    expect(preference.sessionAffinity).toBe(true);
    expect(preference.sessionAffinityRebindOn).toBe('quota');
    expect(preference.generatedAtMs).toBe(NOW);
    const claude = preference.providers[0];
    expect(claude.preferredId).toBe('claude-a.json');
    expect(claude.candidates.map((item) => [item.rank, item.id, item.preferred])).toEqual([
      [1, 'claude-a.json', true],
      [2, 'claude-b.json', false],
    ]);
    expect(claude.candidates[0].resetAtMs).toBe(Date.parse('2026-11-15T09:00:00Z'));
    expect(claude.candidates[1].resetAtMs).toBeNull();
    expect(claude.candidates[1].window).toBe('');
  });

  test('an empty preferred_id marks no candidate as preferred', () => {
    const preference = normalizeRoutingPreference({
      strategy: 'round-robin',
      providers: [
        {
          provider: 'codex',
          preferred_id: '',
          candidates: [{ id: 'x', preferred: true }, { id: 'y' }],
        },
        { candidates: [] },
      ],
    });
    expect(preference.strategyActive).toBe(false);
    expect(preference.providers).toHaveLength(1);
    expect(preference.providers[0].candidates.map((item) => [item.rank, item.preferred])).toEqual([
      [1, false],
      [2, false],
    ]);
  });
});

describe('routing preference API', () => {
  const restores: Array<{ mockRestore: () => void }> = [];
  afterEach(() => restores.splice(0).forEach((spy) => spy.mockRestore()));

  test('reads /routing/preference and resolves null on 404', async () => {
    const get = spyOn(apiClient, 'get').mockImplementation((async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    }) as never);
    restores.push(get);
    expect(await quotaPoolApi.getRoutingPreference()).toBeNull();
    expect(get).toHaveBeenCalledWith('/routing/preference');
  });

  test('rethrows other failures', async () => {
    const get = spyOn(apiClient, 'get').mockImplementation((async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    }) as never);
    restores.push(get);
    await expect(quotaPoolApi.getRoutingPreference()).rejects.toThrow('boom');
  });

  test('the pool view never reads the destructive usage queue', () => {
    const sources = [
      'src/services/api/quotaPool.ts',
      'src/features/quota/QuotaPage.tsx',
      'src/features/quota/pool/usePoolData.ts',
      'src/features/quota/pool/logic.ts',
      'src/features/quota/pool/lanes.ts',
    ].map((path) => readFileSync(path, 'utf8'));
    sources.forEach((source) => expect(source).not.toContain('usage/queue'));
  });
});

describe('pool logic', () => {
  test('cache read share uses input + cache read + cache write as the denominator', () => {
    const share = cacheReadShare({
      requests: 3,
      failed: 0,
      inputTokens: 120,
      cacheReadTokens: 9000,
      cacheWriteTokens: 500,
      outputTokens: 300,
    });
    expect(share).toBeCloseTo(9000 / 9620, 10);
    expect(
      cacheReadShare({
        requests: 1,
        failed: 1,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50,
      })
    ).toBeNull();
    expect(cacheReadShare(undefined)).toBeNull();
  });

  test('long window is chosen by length, not by name', () => {
    const codex = normalizedFiles().find((item) => item.name === 'codex-c.json');
    expect(longWindowOf(codex?.quotaWindows ?? [])?.name).toBe('primary');
    expect(
      longWindowOf([
        { name: '7d', windowMinutes: null, resetAtMs: null, status: '', usedPercent: 10 },
      ])?.name
    ).toBe('7d');
    expect(
      longWindowOf([
        { name: '5h', windowMinutes: 300, resetAtMs: null, status: '', usedPercent: 10 },
      ])
    ).toBeNull();
  });

  test('accounts are grouped per provider, matched by auth index and ordered by rank', () => {
    const preference = normalizeRoutingPreference(PREFERENCE_PAYLOAD);
    const pool = buildPoolAccounts(normalizedFiles(), preference);
    expect(pool.claude.map((account) => account.file.name)).toEqual([
      'claude-a.json',
      'claude-b.json',
      'legacy.json',
    ]);
    expect(pool.claude[0].candidate?.preferred).toBe(true);
    expect(pool.claude[2].candidate).toBeNull();
    expect(pool.codex.map((account) => account.file.name)).toEqual(['codex-c.json']);
  });

  test('summary covers enabled accounts and counts unknown resets', () => {
    const pool = buildPoolAccounts(normalizedFiles(), null);
    const claude = summarizePool(pool.claude, NOW);
    expect(claude.accountCount).toBe(3);
    expect(claude.enabledCount).toBe(2);
    expect(claude.avgLongUsedPercent).toBe(60);
    expect(claude.maxLongUsedPercent).toBe(60);
    expect(claude.earliestLongResetMs).toBe(Date.parse('2026-11-15T09:00:00Z'));
    // legacy.json is enabled but has never served a request since the restart.
    expect(claude.unknownResetCount).toBe(1);
    expect(claude.cacheReadShare24h).toBeCloseTo(120000 / 129500, 10);

    const codex = summarizePool(pool.codex, NOW);
    expect(codex.avgLongUsedPercent).toBe(80);
    expect(codex.earliestLongResetMs).toBeNull();
    expect(codex.unknownResetCount).toBe(1);
    expect(codex.cacheReadShare24h).toBeNull();
  });

  test('past resets do not count as the earliest upcoming reset', () => {
    const pool = buildPoolAccounts(normalizedFiles(), null);
    const later = Date.parse('2026-11-16T00:00:00Z');
    expect(summarizePool(pool.claude, later).earliestLongResetMs).toBeNull();
  });

  test('window lengths and statuses', () => {
    expect(windowLengthParts(300)).toEqual({ value: 5, unit: 'hour' });
    expect(windowLengthParts(10080)).toEqual({ value: 7, unit: 'day' });
    expect(windowLengthParts(90)).toEqual({ value: 90, unit: 'minute' });
    expect(windowLengthParts(null)).toBeNull();
    // Upstream may report a minute less than the nominal length.
    expect(windowLengthParts(299)).toEqual({ value: 5, unit: 'hour' });
    expect(windowLengthParts(10079)).toEqual({ value: 7, unit: 'day' });
    expect(windowTone('allowed')).toBe('ok');
    expect(windowTone('allowed_warning')).toBe('warning');
    expect(windowTone('rejected')).toBe('limited');
    expect(windowTone('')).toBe('unknown');
  });
});

describe('pool rendering', () => {
  const initialLanguage = i18n.language;
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterAll(async () => {
    await i18n.changeLanguage(initialLanguage);
  });

  const renderLanes = (props: Partial<PoolLanesProps> & Pick<PoolLanesProps, 'accounts'>) =>
    renderToStaticMarkup(
      createElement(PoolLanes, {
        startMs: NOW - 7 * DAY,
        endMs: NOW + 7 * DAY,
        nowMs: NOW,
        color: '#c05621',
        showEmails: false,
        pending: new Set<string>(),
        disableControls: false,
        onToggle: () => {},
        expanded: new Set<string>(),
        onToggleExpanded: () => {},
        ...props,
      })
    );

  test('a lane shows rank, remaining per window, cache share and the live weekly bar', () => {
    const pool = buildPoolAccounts(
      normalizedFiles(),
      normalizeRoutingPreference(PREFERENCE_PAYLOAD)
    );
    const html = renderLanes({ accounts: pool.claude });
    expect(html).toContain('#1');
    expect(html).toContain('Preferred');
    // Remaining, not used: 5h used 25% and 7d used 60%.
    expect(html).toContain('75%');
    expect(html).toContain('40%');
    // Window names and "Cache" are labelled once in the header row, values sit in the lanes.
    expect(html).toContain('>Remaining<');
    expect(html).toContain('>Cache<');
    expect(html).toContain('93%');
    expect(html).toMatch(/Nov \d+, [^"]* → Nov 15, /);
    expect(html).toContain('aria-label="Enable claude-a.json"');
    // Emails stay masked until the page toggle reveals them.
    expect(html).not.toContain('a@example.com');
    expect(renderLanes({ accounts: pool.claude, showEmails: true })).toContain('a@example.com');
  });

  test('a lane without a weekly reset says so instead of drawing bars', () => {
    const pool = buildPoolAccounts(normalizedFiles(), null);
    const html = renderLanes({ accounts: pool.codex });
    expect(html).toContain('Weekly reset not reported yet');
    expect(html).toContain('20%');
    expect(html).not.toContain('Details');
  });

  test('Codex windows are labelled by length with the time until they reset', () => {
    const pool = buildPoolAccounts(normalizedFiles(), null);
    const account = {
      ...pool.codex[0],
      windows: [
        {
          name: 'primary',
          windowMinutes: 300,
          resetAtMs: NOW + 2 * HOUR + 53 * MINUTE,
          status: '',
          usedPercent: 0,
        },
        {
          name: 'secondary',
          windowMinutes: 10080,
          resetAtMs: NOW + 2 * DAY + 22 * HOUR,
          status: '',
          usedPercent: 65,
        },
      ],
    };
    const html = renderLanes({ accounts: [account] });
    // Header row and lane.
    expect(html.match(/>5h</g)?.length).toBe(2);
    expect(html.match(/>7d</g)?.length).toBe(2);
    expect(html).not.toContain('primary');
    expect(html).not.toContain('secondary');
    expect(html).toContain('<span>100%</span><span>2h 53m</span>');
    expect(html).toContain('<span>35%</span><span>2d 22h</span>');
    expect(html).toMatch(/title="5h · [^"]* · resets [^"]* \(in 2h 53m\)"/);

    // The last minute does not read "0m", and a passed reset shows no time at all.
    const at = (resetAtMs: number) =>
      renderLanes({
        accounts: [{ ...account, windows: [{ ...account.windows[0], resetAtMs }] }],
      });
    expect(at(NOW + 1000)).toContain('<span>100%</span><span>1m</span>');
    expect(at(NOW - 1000)).toContain('<span><span>100%</span></span>');
  });

  test('details open the account card inline', () => {
    const pool = buildPoolAccounts(normalizedFiles(), null);
    const account = pool.claude[0];
    const html = renderLanes({
      accounts: [account],
      expanded: new Set([account.key]),
      renderDetails: () => createElement('div', null, 'full card'),
    });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Hide details');
    expect(html).toContain('full card');
  });
});

describe('pool lanes model', () => {
  const window = (overrides: Partial<QuotaWindow>): QuotaWindow => ({
    name: '7d',
    windowMinutes: 7 * 24 * 60,
    resetAtMs: NOW + 2 * DAY,
    status: '',
    usedPercent: 60,
    ...overrides,
  });

  test('projects past, live and next occurrences onto the range', () => {
    const bars = projectWindowBars(window({}), NOW - 7 * DAY, NOW + 7 * DAY, NOW);
    expect(bars.map((bar) => bar.state)).toEqual(['past', 'live', 'next']);
    const live = bars[1];
    expect(live.endMs).toBe(NOW + 2 * DAY);
    expect(live.remainingPercent).toBe(40);
    expect(live.usedFillPercent).toBeCloseTo(60);
    expect(bars[0].remainingPercent).toBeNull();
    expect(bars[0].leftPercent).toBe(0);
    expect(bars[2].leftPercent + bars[2].widthPercent).toBeCloseTo(100);
  });

  test('draws nothing without a reset or length, and drops stale usage', () => {
    expect(projectWindowBars(window({ resetAtMs: null }), NOW - DAY, NOW + DAY, NOW)).toEqual([]);
    expect(projectWindowBars(window({ windowMinutes: null }), NOW - DAY, NOW + DAY, NOW)).toEqual(
      []
    );
    const expired = projectWindowBars(window({ resetAtMs: NOW - DAY }), NOW - DAY, NOW + DAY, NOW);
    expect(expired.every((bar) => bar.remainingPercent === null)).toBe(true);
  });

  test('a lane draws the long window only', () => {
    const lane = buildAccountLane(
      [window({}), window({ name: '5h', windowMinutes: 300 })],
      NOW - DAY,
      NOW + DAY,
      NOW
    );
    expect(lane.long?.name).toBe('7d');
    expect(lane.bars.map((bar) => bar.state)).toEqual(['live']);
  });

  test('the reset label moves out of the way of the now line', () => {
    const bar = { leftPercent: 20, widthPercent: 40 }; // 200px..600px on a 1000px track
    expect(placeBarLabel(bar, [], 120, 1000)).toBe('inside-end');
    // Now near the bar end: room only on its left.
    expect(placeBarLabel(bar, [{ leftPercent: 50, widthPercent: 2 }], 120, 1000)).toBe(
      'inside-start'
    );
    // Now in the middle of a short bar: no room inside, so after the bar.
    expect(
      placeBarLabel(
        { leftPercent: 40, widthPercent: 12 },
        [{ leftPercent: 45, widthPercent: 2 }],
        120,
        1000
      )
    ).toBe('after');
    // Bar at the track end: before it.
    expect(
      placeBarLabel(
        { leftPercent: 88, widthPercent: 12 },
        [{ leftPercent: 93, widthPercent: 2 }],
        120,
        1000
      )
    ).toBe('before');
    // A banked reset pin after the bar pushes the label before it.
    expect(
      placeBarLabel(
        { leftPercent: 40, widthPercent: 12 },
        [
          { leftPercent: 45, widthPercent: 2 },
          { leftPercent: 58, widthPercent: 1 },
        ],
        120,
        1000
      )
    ).toBe('before');
    expect(placeBarLabel(bar, [], 120, 0)).toBe('inside-end');
  });

  test('meter tone follows the status first, then the remaining share', () => {
    expect(meterTone(window({ status: 'rejected', usedPercent: 10 }))).toBe('limited');
    expect(meterTone(window({ usedPercent: 85 }))).toBe('warning');
    expect(meterTone(window({ usedPercent: 100 }))).toBe('limited');
    expect(meterTone(window({ usedPercent: 10 }))).toBe('ok');
    expect(meterTone(window({ usedPercent: null }))).toBe('unknown');
  });

  test('columns list every window name once, shortest window first', () => {
    const columns = laneColumns([
      [window({}), window({ name: '5h', windowMinutes: 300 })],
      [window({ name: '7d_sonnet' }), window({ name: '5h', windowMinutes: 300 })],
    ]);
    expect(columns.map((column) => column.name)).toEqual(['5h', '7d', '7d_sonnet']);
  });

  test('positional Codex windows share a column by length, not by position', () => {
    const columns = laneColumns([
      [
        window({ name: 'primary', windowMinutes: 300 }),
        window({ name: 'secondary', windowMinutes: 10080 }),
      ],
      // A plan without a 5-hour limit reports the weekly window first.
      [window({ name: 'primary', windowMinutes: 10079 })],
      [window({ name: 'secondary', windowMinutes: null })],
    ]);
    expect(columns).toEqual([
      { key: 'length:300', name: '', windowMinutes: 300 },
      { key: 'length:10080', name: '', windowMinutes: 10080 },
      { key: 'secondary', name: 'secondary', windowMinutes: null },
    ]);
  });

  test('a lane leaves an empty cell for a window it does not report', () => {
    const base = buildPoolAccounts(normalizedFiles(), null).claude[0];
    const poolAccountStub = (key: string) => ({ ...base, key, file: { ...base.file, name: key } });
    const html = renderToStaticMarkup(
      createElement(PoolLanes, {
        accounts: [
          { ...poolAccountStub('a'), windows: [window({}), window({ name: '7d_sonnet' })] },
          { ...poolAccountStub('b'), windows: [window({})] },
        ],
        startMs: NOW - 7 * DAY,
        endMs: NOW + 7 * DAY,
        nowMs: NOW,
        color: '#c05621',
        showEmails: false,
        pending: new Set<string>(),
        disableControls: false,
        onToggle: () => {},
        expanded: new Set<string>(),
        onToggleExpanded: () => {},
      })
    );
    // Header + two lanes: 7d in all three rows, 7d_sonnet labelled once and filled once.
    expect(html.match(/>7d_sonnet</g)?.length).toBe(2);
  });

  test('banked resets come from Codex credits and Claude grants, soonest first', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const codex = bankedResetsOf(
      'codex',
      {
        status: 'success',
        rateLimitResetCredits: [
          {
            id: 'late',
            status: 'available',
            grantedAt: iso(NOW - DAY),
            expiresAt: iso(NOW + 9 * DAY),
          },
          { id: 'spent', status: 'used', grantedAt: '', expiresAt: iso(NOW + DAY) },
          { id: 'soon', status: 'available', grantedAt: '', expiresAt: iso(NOW + 2 * DAY) },
        ],
      },
      null
    );
    expect(codex.map((reset) => [reset.id, reset.index, reset.left])).toEqual([
      ['soon', 3, null],
      ['late', 1, null],
    ]);
    // Only a fetched quota counts; a passive or failed state has no credits.
    expect(bankedResetsOf('codex', { status: 'idle' }, null)).toEqual([]);

    const grant = (id: string, left: number, endsAt: string | null) => ({
      id,
      label: '',
      resetsTotal: 3,
      resetsLeft: left,
      startsAt: null,
      endsAt,
      clears: [],
      paused: false,
      usableNow: false,
      useRequiresLimit: true,
      percentUsed: {},
    });
    const claude = bankedResetsOf('claude', undefined, {
      eligible: true,
      ineligibleReason: null,
      atLimit: false,
      grants: [
        grant('used-up', 0, iso(NOW + DAY)),
        grant('open', 2, iso(NOW + 3 * DAY)),
        grant('no-end', 1, null),
      ],
      nextGrantId: null,
      weeklyResetsAt: null,
      cooldownUntil: null,
    });
    expect(claude.map((reset) => [reset.id, reset.left, reset.total])).toEqual([['open', 2, 3]]);
    expect(bankedResetsOf('claude', undefined, null)).toEqual([]);
  });

  test('banked resets split into pins on the range and later expiries', () => {
    const reset = (id: string, expiresAtMs: number) => ({
      id,
      label: '',
      index: 1,
      expiresAtMs,
      grantedAtMs: null,
      left: null,
      total: null,
    });
    const { marks, later } = projectBankedResets(
      [reset('expired', NOW - DAY), reset('in', NOW + DAY), reset('out', NOW + 20 * DAY)],
      NOW - 7 * DAY,
      NOW + 7 * DAY,
      NOW
    );
    expect(marks.map((mark) => [mark.id, Math.round(mark.leftPercent * 100) / 100])).toEqual([
      ['in', 57.14],
    ]);
    expect(later.map((item) => item.id)).toEqual(['out']);
  });

  test('a lane pins banked resets on its track with their expiry in the tooltip', async () => {
    const initialLanguage = i18n.language;
    await i18n.changeLanguage('en');
    const account = buildPoolAccounts(normalizedFiles(), null).claude[0];
    const reset = (id: string, expiresAtMs: number) => ({
      id,
      label: 'Spring bonus',
      index: 1,
      expiresAtMs,
      grantedAtMs: null,
      left: 2,
      total: 3,
    });
    const renderLanes = (props: Partial<PoolLanesProps> & Pick<PoolLanesProps, 'accounts'>) =>
      renderToStaticMarkup(
        createElement(PoolLanes, {
          startMs: NOW - 7 * DAY,
          endMs: NOW + 7 * DAY,
          nowMs: NOW,
          color: '#c05621',
          showEmails: false,
          pending: new Set<string>(),
          disableControls: false,
          onToggle: () => {},
          expanded: new Set<string>(),
          onToggleExpanded: () => {},
          ...props,
        })
      );
    const html = renderLanes({
      accounts: [account],
      bankedResets: [[reset('in', NOW + DAY), reset('out', NOW + 20 * DAY)]],
    });
    // One pin on the range, one marker for the expiry past it.
    expect(html.match(/role="img" aria-label="Manual reset/g)?.length).toBe(2);
    expect(html).toContain('Manual reset · Spring bonus · 2 / 3 resets remaining');
    expect(html).toContain('Expires: Nov 14');
    expect(renderLanes({ accounts: [account] })).not.toContain('Manual reset');
    await i18n.changeLanguage(initialLanguage);
  });
});
