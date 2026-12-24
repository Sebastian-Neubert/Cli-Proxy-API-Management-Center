import { apiClient } from '@/services/api/client';
import {
  readClaudeResetGrants,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/quota';

export const RESET_GRANT_READ_DELAY_MS = 2000;

/** One delayed attempt per effect activation, never an automatic retry. */
export function scheduleResetGrantRead(start: () => void, current: () => boolean) {
  const timeout = setTimeout(() => {
    if (current()) start();
  }, RESET_GRANT_READ_DELAY_MS);
  return () => clearTimeout(timeout);
}

export type ResetGrantStatusRead = {
  status: AnthropicResetGrantStatus;
  /** When the read started. */
  readAtMs: number;
};
export type ResetGrantCardRead =
  ResetGrantStatusRead | { message: 'rate_limited' | 'read_error'; readAtMs: number };

/**
 * The last reset spent per credential. What was requested before still counts that reset, and
 * so does the proxy snapshot shown at that time if the proxy sends it again.
 */
const spentResets = new Map<string, { atMs: number; snapshotAtMs?: number }>();

export function markResetSpent(authIndex: string, snapshot: AuthFileItem['bankedResets']) {
  spentResets.set(authIndex, { atMs: Date.now(), snapshotAtMs: snapshot?.observedAtMs });
}

const lastSpend = (authIndex: string | null) => spentResets.get(authIndex ?? '');

const readBeforeSpend = (authIndex: string | null, readAtMs: number) =>
  readAtMs <= (lastSpend(authIndex)?.atMs ?? -Infinity);

/** Only card reads are shared. Spending still performs its own fresh preflight reads. */
export function createResetGrantReader(
  deps = {
    revision: () => apiClient.getConnectionRevision(),
    read: readClaudeResetGrants,
  }
) {
  let session = deps.revision();
  const inFlight = new Map<string, { readAtMs: number; request: Promise<ResetGrantStatusRead> }>();
  return (authIndex: string) => {
    const revision = deps.revision();
    if (revision !== session) {
      session = revision;
      inFlight.clear();
    }
    const existing = inFlight.get(authIndex);
    if (existing && !readBeforeSpend(authIndex, existing.readAtMs)) return existing.request;
    const readAtMs = Date.now();
    const request = deps
      .read(authIndex)
      .then((status) => {
        if (deps.revision() !== revision) throw new Error('session');
        return { status, readAtMs };
      })
      .finally(() => {
        if (inFlight.get(authIndex)?.request === request) inFlight.delete(authIndex);
      });
    inFlight.set(authIndex, { readAtMs, request });
    return request;
  };
}

export const readResetGrantsForCard = createResetGrantReader();

/**
 * The newer of the card's own read and the proxy's snapshot in the credential list. Either
 * is left out while it still counts a spent reset.
 */
export function newestResetGrants(
  read: ResetGrantCardRead | null | undefined,
  file: AuthFileItem
): AnthropicResetGrantStatus | null {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  const own = read && 'status' in read && !readBeforeSpend(authIndex, read.readAtMs) ? read : null;
  const snapshot = file.bankedResets;
  const spent =
    lastSpend(authIndex)?.snapshotAtMs === snapshot?.observedAtMs ||
    readBeforeSpend(authIndex, snapshot?.requestedAtMs ?? Infinity);
  if (!snapshot?.claude || spent) return own?.status ?? null;
  return own && own.readAtMs >= snapshot.observedAtMs ? own.status : snapshot.claude;
}

/**
 * Outcome of the automatic card read per fetched quota state, success or failure.
 * A card that remounts with the same fetched state (pagination, sort or passive-poll
 * reorder) reuses it instead of reading again; a new manual fetch is a new state
 * object and reads fresh, and so does a card or lane after a reset was spent.
 */
const cardReadsByState = new WeakMap<object, ResetGrantCardRead>();

export function rememberResetGrantRead(state: unknown, read: ResetGrantCardRead) {
  if (!state || typeof state !== 'object') return;
  // Reads can land out of order.
  const known = cardReadsByState.get(state);
  if (!known || known.readAtMs <= read.readAtMs) cardReadsByState.set(state, read);
}

export function recallResetGrantRead(
  state: unknown,
  authIndex: string | null
): ResetGrantCardRead | undefined {
  const read = state && typeof state === 'object' ? cardReadsByState.get(state) : undefined;
  return read && readBeforeSpend(authIndex, read.readAtMs) ? undefined : read;
}
