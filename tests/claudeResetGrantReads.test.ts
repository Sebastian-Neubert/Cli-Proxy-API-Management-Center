import { expect, setSystemTime, test } from 'bun:test';
import {
  createResetGrantReader,
  newestResetGrants,
  scheduleResetGrantRead,
  RESET_GRANT_READ_DELAY_MS,
  recallResetGrantRead,
  rememberResetGrantRead,
} from '../src/features/quota/providers/claude/resetGrantReads';
import { markResetSpent } from '../src/features/quota/spentResets';
import type { AnthropicResetGrantStatus } from '../src/services/api/claudeResetGrants';
import { apiClient } from '../src/services/api/client';

const status: AnthropicResetGrantStatus = {
  eligible: false,
  ineligibleReason: null,
  atLimit: false,
  grants: [],
  nextGrantId: null,
  weeklyResetsAt: null,
  cooldownUntil: null,
};
const deferred = () => {
  let resolve!: (value: AnthropicResetGrantStatus) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<AnthropicResetGrantStatus>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

test('waits 2000ms; cleanup cancels and stale sessions cannot dispatch', async () => {
  expect(RESET_GRANT_READ_DELAY_MS).toBe(2000);
  let reads = 0;
  let session = 1;
  const start = () => {
    reads += 1;
  };
  const cancel = scheduleResetGrantRead(start, () => true);
  const cancelStale = scheduleResetGrantRead(start, () => session === 1);
  const cancelActive = scheduleResetGrantRead(start, () => true);
  try {
    expect(reads).toBe(0);
    cancel(); // Effect cleanup: refresh, unmount, or connection change.
    session = 2; // Also guard a connection change before React cleanup runs.
    await Bun.sleep(1900);
    expect(reads).toBe(0);
    await Bun.sleep(200);
    expect(reads).toBe(1);
    await Bun.sleep(100);
    expect(reads).toBe(1);
  } finally {
    cancel();
    cancelStale();
    cancelActive();
  }
});

test('shares concurrent credential reads only within a session and never caches results', async () => {
  let revision = 1;
  const requests: ReturnType<typeof deferred>[] = [];
  const read = createResetGrantReader({
    revision: () => revision,
    read: () => {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
  });
  const old = read('a');
  expect(read('a') === old).toBe(true);
  const other = read('b');
  expect(requests).toHaveLength(2);
  revision = 2;
  const fresh = read('a');
  expect(fresh === old).toBe(false);
  const staleResult = old.catch((error: unknown) => error);
  requests[0].resolve(status);
  expect(await staleResult).toMatchObject({ message: 'session' });
  expect(read('a') === fresh).toBe(true); // Old cleanup must not delete the new session read.
  const otherResult = other.catch((error: unknown) => error);
  requests[1].resolve(status);
  expect(await otherResult).toMatchObject({ message: 'session' });
  requests[2].resolve(status);
  expect((await fresh).status).toBe(status);
  const next = read('a');
  expect(requests).toHaveLength(4);
  requests[3].resolve(status);
  await next;
});

test('failed reads are released without automatic retry', async () => {
  let calls = 0;
  const read = createResetGrantReader({
    revision: () => 1,
    read: async () => {
      calls += 1;
      throw new Error('rate limited');
    },
  });
  await expect(read('a')).rejects.toThrow('rate limited');
  expect(calls).toBe(1);
  await expect(read('a')).rejects.toThrow('rate limited');
  expect(calls).toBe(2);
});

test('a remount with the same fetched state reuses the last read; a new fetch does not', () => {
  const fetched = { status: 'success' };
  expect(recallResetGrantRead(fetched, 'idx-a')).toBeUndefined();
  rememberResetGrantRead(fetched, { status, readAtMs: 1 });
  expect(recallResetGrantRead(fetched, 'idx-a')).toEqual({ status, readAtMs: 1 });
  rememberResetGrantRead(fetched, { message: 'rate_limited', readAtMs: 2 });
  expect(recallResetGrantRead(fetched, 'idx-a')).toEqual({ message: 'rate_limited', readAtMs: 2 });
  expect(recallResetGrantRead({ status: 'success' }, 'idx-a')).toBeUndefined();
  rememberResetGrantRead(undefined, { status, readAtMs: 1 });
  expect(recallResetGrantRead(undefined, 'idx-a')).toBeUndefined();
});

test('shows the newer of the card read and the proxy snapshot', () => {
  const passive: AnthropicResetGrantStatus = { ...status, eligible: true };
  const file = {
    name: 'claude-a.json',
    auth_index: 'idx-a',
    bankedResets: { observedAtMs: 1000, autoUse: true, claude: passive },
  };
  // Without a fetch the snapshot alone fills the card and the lane.
  expect(newestResetGrants(undefined, file)).toBe(passive);
  expect(newestResetGrants({ status, readAtMs: 999 }, file)).toBe(passive);
  expect(newestResetGrants({ status, readAtMs: 1000 }, file)).toBe(status);
  // A failed card read does not hide what the proxy knows.
  expect(newestResetGrants({ message: 'read_error', readAtMs: 1001 }, file)).toBe(passive);
  expect(
    newestResetGrants({ message: 'read_error', readAtMs: 1001 }, { name: 'claude-a.json' })
  ).toBeNull();
});

test('a spent reset takes the snapshot loaded at that time out until the proxy sends another', () => {
  const passive: AnthropicResetGrantStatus = { ...status, eligible: true };
  // The proxy clock may run ahead, so the times say nothing about the order.
  const before = { observedAtMs: Date.now() + 60_000, autoUse: true, claude: passive };
  const file = { name: 'claude-spent.json', auth_index: 'idx-spent', bankedResets: before };
  const read = { status, readAtMs: Date.now() + 1 };
  expect(newestResetGrants(read, file)).toBe(passive);
  setSystemTime(read.readAtMs - 1);
  try {
    markResetSpent('idx-spent', before, apiClient.getConnectionRevision());
  } finally {
    setSystemTime();
  }
  expect(newestResetGrants(undefined, file)).toBeNull();
  expect(newestResetGrants(read, file)).toBe(status);
  const next = { ...before, observedAtMs: before.observedAtMs + 1 };
  expect(newestResetGrants(undefined, { ...file, bankedResets: next })).toBe(passive);
  expect(newestResetGrants(undefined, { ...file, auth_index: 'idx-other' })).toBe(passive);
  // A poll that was under way may deliver yet another snapshot from before.
  const requested = (requestedAtMs: number) => ({
    ...file,
    bankedResets: { ...next, requestedAtMs },
  });
  expect(newestResetGrants(undefined, requested(read.readAtMs - 2))).toBeNull();
  expect(newestResetGrants(undefined, requested(read.readAtMs))).toBe(passive);
});

test('a read that started before a spent reset is neither shown, reused nor shared', async () => {
  const requests: ReturnType<typeof deferred>[] = [];
  const read = createResetGrantReader({
    revision: () => 1,
    read: () => {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
  });
  const file = { name: 'claude-lane.json', auth_index: 'idx-lane' };
  const fetched = { status: 'success' };
  const start = Date.now();
  try {
    setSystemTime(start);
    const early = read('idx-lane');
    setSystemTime(start + 1000);
    markResetSpent('idx-lane', undefined, apiClient.getConnectionRevision());
    setSystemTime(start + 2000);
    const late = read('idx-lane');
    expect(requests).toHaveLength(2);

    // The early read lands last and still counts the reset.
    requests[1].resolve(status);
    requests[0].resolve({ ...status, eligible: true });
    rememberResetGrantRead(fetched, await early);
    expect(newestResetGrants(await early, file)).toBeNull();
    expect(recallResetGrantRead(fetched, 'idx-lane')).toBeUndefined();

    rememberResetGrantRead(fetched, { message: 'read_error', readAtMs: start });
    expect(recallResetGrantRead(fetched, 'idx-lane')).toBeUndefined();

    rememberResetGrantRead(fetched, await late);
    rememberResetGrantRead(fetched, await early);
    expect(newestResetGrants(recallResetGrantRead(fetched, 'idx-lane'), file)).toBe(status);
  } finally {
    setSystemTime();
  }
});
