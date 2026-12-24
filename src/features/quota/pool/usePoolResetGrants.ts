/**
 * Claude reset-grant reads for the pool lanes. Uses the quota card's delayed read, in-flight
 * dedupe and per-state memo, so an opened details card reuses the lane's read and the
 * other way round. One attempt per fetched quota state, never an automatic retry. The
 * proxy's own snapshot fills in without any read.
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
  newestResetGrants,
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
      const authIndex = normalizeAuthIndex(account.file.auth_index ?? account.file.authIndex);
      if (!state || status === 'idle' || status === 'loading' || !authIndex) return [];
      return recallResetGrantRead(state, authIndex) ? [] : [{ state, authIndex }];
    });
    if (reads.length === 0) return;
    let cancelled = false;
    const session = apiClient.getConnectionRevision();
    const sameSession = () => session === apiClient.getConnectionRevision();
    const cancelRead = scheduleResetGrantRead(
      () => {
        reads.forEach(({ state, authIndex }) => {
          // An opened details card may have read it during the delay.
          if (recallResetGrantRead(state, authIndex)) return;
          const readAtMs = Date.now();
          void readResetGrantsForCard(authIndex)
            .then(
              (read) => {
                if (sameSession()) rememberResetGrantRead(state, read);
              },
              (error: unknown) => {
                const message =
                  error instanceof AnthropicResetGrantError && error.code === 'rate_limited'
                    ? 'rate_limited'
                    : 'read_error';
                if (sameSession()) rememberResetGrantRead(state, { message, readAtMs });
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

  return ({ file }) => {
    const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
    return newestResetGrants(
      recallResetGrantRead(quotaByKey[getQuotaCacheKey(file)], authIndex),
      file
    );
  };
}
