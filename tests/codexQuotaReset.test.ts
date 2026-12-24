import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { TFunction } from 'i18next';
import { passiveCodexResets } from '@/features/quota/passiveQuota';
import { CODEX_CONFIG } from '@/features/quota/providers/codex/data';
import { markResetSpent } from '@/features/quota/spentResets';
import { apiCallApi, authFilesApi, apiClient } from '@/services/api';
import {
  CODEX_RATE_LIMIT_RESET_CREDITS_CONSUME_URL,
  CODEX_RATE_LIMIT_RESET_CREDITS_URL,
} from '@/utils/quota';

const t = ((key: string) => key) as TFunction;
const file = { name: 'codex-test.json', auth_index: 'test-index', type: 'codex' };
const response = (body: unknown, statusCode = 200) => ({
  statusCode,
  body,
  bodyText: JSON.stringify(body),
  header: {},
});
const reset = () => CODEX_CONFIG.resetQuota!(file, t);
const withOneReset = (observedAtMs: number, requestedAtMs?: number) => ({
  ...file,
  bankedResets: {
    observedAtMs,
    requestedAtMs,
    autoUse: true,
    codex: { availableCount: 1, applicableAvailableCount: null, credits: [] },
  },
});
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
});

function setup(body: unknown, statusCode = 200) {
  const calls: string[] = [];
  const request = spyOn(apiCallApi, 'request').mockImplementation(async (payload) => {
    if (payload.url === CODEX_RATE_LIMIT_RESET_CREDITS_CONSUME_URL) {
      calls.push('consume');
      return response(body, statusCode);
    }
    calls.push('read');
    return response({});
  });
  const clear = spyOn(authFilesApi, 'resetCooldown').mockImplementation(async () => {
    calls.push('clear');
    return { status: 'ok', auth_index: 'test-index', models: [] };
  });
  mocks.push(request, clear);
  return { calls, request, clear };
}

describe('Codex reset gateway cooldown', () => {
  test.each(['reset', 'already_redeemed'])(
    'clears only after confirmed %s, before reads',
    async (code) => {
      const { calls, clear } = setup({ code, windows_reset: 0 });
      await reset();
      expect(calls.slice(0, 3)).toEqual(['consume', 'clear', 'read']);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledWith('test-index');
    }
  );

  test.each(['no_credit', 'nothing_to_reset', 'unknown'])('does not clear for %s', async (code) => {
    const { calls } = setup({ code });
    await expect(reset()).rejects.toThrow('codex_quota.reset_not_confirmed');
    expect(calls).toEqual(['consume']);
  });

  test('does not clear on HTTP failure', async () => {
    const { calls } = setup({ code: 'reset' }, 503);
    await expect(reset()).rejects.toThrow();
    expect(calls).toEqual(['consume']);
  });

  test('does not clear on transport failure', async () => {
    const { request, clear } = setup({});
    request.mockRejectedValue(new Error('timeout'));
    await expect(reset()).rejects.toThrow('timeout');
    expect(clear).not.toHaveBeenCalled();
  });

  test('directs cooldown failures to manual clearing, without another consume', async () => {
    const { request, clear } = setup({ code: 'reset' });
    clear.mockRejectedValue(new Error('offline'));
    await expect(reset()).rejects.toThrow('codex_quota.reset_cooldown_failed');
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('rejects mismatched cooldown acknowledgements', async () => {
    const { clear } = setup({ code: 'reset' });
    clear.mockResolvedValue({ status: 'ok', auth_index: 'other-index', models: [] });
    await expect(reset()).rejects.toThrow('codex_quota.reset_cooldown_failed');
  });

  test('leaves out the list from before the reset when the new one cannot be read', async () => {
    const { request } = setup({ code: 'reset' });
    request.mockImplementation(async ({ url }) =>
      url === CODEX_RATE_LIMIT_RESET_CREDITS_URL
        ? response({}, 500)
        : response({ code: 'reset', plan_type: 'plus' })
    );
    const observedAtMs = Date.now() - 60_000;
    const listed = (seconds: number, requestedAtMs: number) => ({
      ...withOneReset(observedAtMs + seconds * 1000, requestedAtMs),
      auth_index: 'test-spent',
    });
    const before = listed(0, observedAtMs);
    mocks.push(
      spyOn(authFilesApi, 'resetCooldown').mockResolvedValue({
        status: 'ok',
        auth_index: 'test-spent',
        models: [],
      })
    );
    const fetched = CODEX_CONFIG.buildSuccessState(await CODEX_CONFIG.resetQuota!(before, t));
    expect(fetched.rateLimitResetCreditsError).not.toBe('');
    expect(passiveCodexResets(fetched, before)).toBeNull();
    // The proxy may send the same list again, or a poll from before the reset may arrive late.
    expect(passiveCodexResets(fetched, listed(0, Date.now() + 1))).toBeNull();
    expect(passiveCodexResets(fetched, listed(1, observedAtMs))).toBeNull();
    expect(passiveCodexResets(fetched, listed(1, Date.now() + 1))).toMatchObject({
      rateLimitResetCreditsAvailableCount: 1,
    });
  });

  test.each(['redemption', 'cooldown clearing'])(
    'touches nothing of a connection that replaced this one during %s',
    async (step) => {
      const { request, clear } = setup({});
      let revision = 1;
      mocks.push(spyOn(apiClient, 'getConnectionRevision').mockImplementation(() => revision));
      request.mockImplementation(async () => {
        if (step === 'redemption') revision = 2;
        return response({ code: 'reset' });
      });
      clear.mockImplementation(async () => {
        revision = 2;
        return { status: 'ok', auth_index: 'test-index', models: [] };
      });
      // The other proxy has a credential with the same index, listed before this reset ends.
      const listed = withOneReset(Date.now() - 2000, Date.now() - 1000);
      await expect(CODEX_CONFIG.resetQuota!(listed, t)).rejects.toThrow(
        'codex_quota.reset_cooldown_failed'
      );
      expect(clear).toHaveBeenCalledTimes(step === 'redemption' ? 0 : 1);
      expect(passiveCodexResets(undefined, listed)).toMatchObject({
        rateLimitResetCreditsAvailableCount: 1,
      });
    }
  );

  test('a spent reset does not count on the next connection', async () => {
    setup({ code: 'reset' });
    let revision = 1;
    mocks.push(spyOn(apiClient, 'getConnectionRevision').mockImplementation(() => revision));
    const listed = withOneReset(Date.now() - 1000);
    await CODEX_CONFIG.resetQuota!(listed, t);
    expect(passiveCodexResets(undefined, listed)).toBeNull();
    revision = 2;
    expect(passiveCodexResets(undefined, listed)).toMatchObject({
      rateLimitResetCreditsAvailableCount: 1,
    });
    // A late end on the old connection does not replace what the new one recorded.
    markResetSpent('test-index', listed.bankedResets, 2);
    markResetSpent('test-index', undefined, 1);
    expect(passiveCodexResets(undefined, listed)).toBeNull();
  });
});
