/**
 * Claude reset-grant reads for the pool lanes. Uses the quota card's delayed read, in-flight
 * dedupe and per-state memo, so an opened details card reuses the lane's read and the
 * other way round. One attempt per fetched quota state, never an automatic retry.
 */

import { useEffect, useState } from 'react';
import { apiClient } from '@/services/api/client';
import {
  AnthropicResetGrantError,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';
import { useAuthStore } from '@/stores';
import { normalizeAuthIndex } from '@/utils/quota';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import {
  readResetGrantsForCard,
  recallResetGrantRead,
  rememberResetGrantRead,
  scheduleResetGrantRead,
} from '../providers/claude/resetGrantReads';
import type { PoolAccount } from './logic';

export function usePoolResetGrants(
  accounts: readonly PoolAccount[],
  quotaByKey: Readonly<Record<string, unknown>>
): (account: PoolAccount) => AnthropicResetGrantStatus | null {
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  // Bumped when a read lands; the reads themselves live in the shared memo.
  const [, setLanded] = useState(0);

  useEffect(() => {
    if (!connected) return;
    const reads = accounts.flatMap((account) => {
      if (account.provider !== 'claude' || account.file.disabled) return [];
      const state = quotaByKey[getQuotaCacheKey(account.file)] as { status?: string } | undefined;
      // Same eligibility as the card: any finished fetch, failed ones included.
      const status = state?.status ?? 'idle';
      if (!state || status === 'idle' || status === 'loading' || recallResetGrantRead(state)) {
        return [];
      }
      const authIndex = normalizeAuthIndex(account.file.auth_index ?? account.file.authIndex);
      return authIndex ? [{ state, authIndex }] : [];
    });
    if (reads.length === 0) return;
    let cancelled = false;
    const session = apiClient.getConnectionRevision();
    const sameSession = () => session === apiClient.getConnectionRevision();
    const cancelRead = scheduleResetGrantRead(
      () => {
        reads.forEach(({ state, authIndex }) => {
          // An opened details card may have read it during the delay.
          if (recallResetGrantRead(state)) return;
          void readResetGrantsForCard(authIndex)
            .then(
              (status) => {
                if (sameSession()) rememberResetGrantRead(state, { status });
              },
              (error: unknown) => {
                const message =
                  error instanceof AnthropicResetGrantError && error.code === 'rate_limited'
                    ? 'rate_limited'
                    : 'read_error';
                if (sameSession()) rememberResetGrantRead(state, { message });
              }
            )
            .finally(() => {
              if (!cancelled) setLanded((count) => count + 1);
            });
        });
      },
      () => !cancelled && sameSession()
    );
    return () => {
      cancelled = true;
      cancelRead();
    };
  }, [accounts, quotaByKey, connected]);

  return (account) => {
    const read = recallResetGrantRead(quotaByKey[getQuotaCacheKey(account.file)]);
    return read && 'status' in read ? read.status : null;
  };
}
