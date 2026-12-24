import { apiClient } from '@/services/api/client';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/quota';

/**
 * The last reset spent per credential. What was requested before still counts that reset, and
 * so does the proxy snapshot shown at that time if the proxy sends it again. Another proxy can
 * use the same auth index, so a record only counts on the connection it was made on.
 */
const spentResets = new Map<string, { session: number; atMs: number; snapshotAtMs?: number }>();

const spentReset = (authIndex: string | null) => {
  const spent = spentResets.get(authIndex ?? '');
  return spent?.session === apiClient.getConnectionRevision() ? spent : undefined;
};

/** `session` is the connection revision captured before the reset was spent. */
export function markResetSpent(
  authIndex: string,
  snapshot: AuthFileItem['bankedResets'],
  session: number
) {
  if (session !== apiClient.getConnectionRevision()) return;
  spentResets.set(authIndex, {
    session,
    atMs: Date.now(),
    snapshotAtMs: snapshot?.observedAtMs,
  });
}

export const readBeforeSpend = (authIndex: string | null, readAtMs: number) =>
  readAtMs <= (spentReset(authIndex)?.atMs ?? -Infinity);

/** The proxy's snapshot of a credential, left out while it still counts a spent reset. */
export function unspentSnapshot(file: AuthFileItem): AuthFileItem['bankedResets'] {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  const snapshot = file.bankedResets;
  if (!snapshot || readBeforeSpend(authIndex, snapshot.requestedAtMs ?? Infinity)) return undefined;
  const spent = spentReset(authIndex);
  return spent && spent.snapshotAtMs === snapshot.observedAtMs ? undefined : snapshot;
}
