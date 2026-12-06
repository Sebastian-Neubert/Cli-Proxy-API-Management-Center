import { apiClient } from '@/services/api/client';
import {
  readClaudeResetGrants,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';

export const RESET_GRANT_READ_DELAY_MS = 2000;

/** One delayed attempt per effect activation, never an automatic retry. */
export function scheduleResetGrantRead(start: () => void, current: () => boolean) {
  const timeout = setTimeout(() => {
    if (current()) start();
  }, RESET_GRANT_READ_DELAY_MS);
  return () => clearTimeout(timeout);
}

/** Only card reads are shared. Spending still performs its own fresh preflight reads. */
export function createResetGrantReader(
  deps = {
    revision: () => apiClient.getConnectionRevision(),
    read: readClaudeResetGrants,
  }
) {
  let session = deps.revision();
  const inFlight = new Map<string, ReturnType<typeof readClaudeResetGrants>>();
  return (authIndex: string) => {
    const revision = deps.revision();
    if (revision !== session) {
      session = revision;
      inFlight.clear();
    }
    const existing = inFlight.get(authIndex);
    if (existing) return existing;
    const request = deps
      .read(authIndex)
      .then((result) => {
        if (deps.revision() !== revision) throw new Error('session');
        return result;
      })
      .finally(() => {
        if (inFlight.get(authIndex) === request) inFlight.delete(authIndex);
      });
    inFlight.set(authIndex, request);
    return request;
  };
}

export const readResetGrantsForCard = createResetGrantReader();

export type ResetGrantCardRead =
  | { status: AnthropicResetGrantStatus }
  | { message: 'rate_limited' | 'read_error' };

/**
 * Outcome of the automatic card read per fetched quota state, success or failure.
 * A card that remounts with the same fetched state (pagination, sort or passive-poll
 * reorder) reuses it instead of reading again; a new manual fetch is a new state
 * object and reads fresh.
 */
const cardReadsByState = new WeakMap<object, ResetGrantCardRead>();

export function rememberResetGrantRead(state: unknown, read: ResetGrantCardRead) {
  if (state && typeof state === 'object') cardReadsByState.set(state, read);
}

export function recallResetGrantRead(state: unknown): ResetGrantCardRead | undefined {
  return state && typeof state === 'object' ? cardReadsByState.get(state) : undefined;
}
