import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/quota';

/**
 * The last reset spent per credential. What was requested before still counts that reset, and
 * so does the proxy snapshot shown at that time if the proxy sends it again.
 */
const spentResets = new Map<string, { atMs: number; snapshotAtMs?: number }>();

export function markResetSpent(authIndex: string, snapshot: AuthFileItem['bankedResets']) {
  spentResets.set(authIndex, { atMs: Date.now(), snapshotAtMs: snapshot?.observedAtMs });
}

export const readBeforeSpend = (authIndex: string | null, readAtMs: number) =>
  readAtMs <= (spentResets.get(authIndex ?? '')?.atMs ?? -Infinity);

/** The proxy's snapshot of a credential, left out while it still counts a spent reset. */
export function unspentSnapshot(file: AuthFileItem): AuthFileItem['bankedResets'] {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  const snapshot = file.bankedResets;
  if (!snapshot || readBeforeSpend(authIndex, snapshot.requestedAtMs ?? Infinity)) return undefined;
  const spent = spentResets.get(authIndex ?? '');
  return spent && spent.snapshotAtMs === snapshot.observedAtMs ? undefined : snapshot;
}
