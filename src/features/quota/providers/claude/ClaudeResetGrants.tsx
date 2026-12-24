import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNow } from '@/hooks/useNow';
import { useAuthStore } from '@/stores/useAuthStore';
import { useNotificationStore } from '@/stores';
import { apiClient } from '@/services/api/client';
import { AnthropicResetGrantError } from '@/services/api/claudeResetGrants';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/quota';
import {
  resetGrantOperations,
  RETRY_WINDOW_MS,
  ResetGrantPreflightError,
  resetGrantFailureMessageKey,
} from './resetGrantOperations';
import { canChooseResetGrant } from './resetGrantChoice';
import {
  newestResetGrants,
  readResetGrantsForCard,
  recallResetGrantRead,
  rememberResetGrantRead,
  scheduleResetGrantRead,
  type ResetGrantStatusRead,
} from './resetGrantReads';
import { markResetSpent } from '../../spentResets';

/**
 * Card-owned reads; the session-scoped journal owns spending and ambiguous retries.
 * `readUpstream` allows the card's own read. Without it the card still shows the snapshot
 * the proxy sent with the credential.
 */
export function useClaudeResetGrants(
  file: AuthFileItem,
  readUpstream: boolean,
  disabled: boolean,
  refreshToken: unknown,
  onRefresh: () => void
) {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const [session] = useState(() => apiClient.getConnectionRevision());
  const sessionActive =
    connectionStatus === 'connected' && session === apiClient.getConnectionRevision();
  const showNotification = useNotificationStore((state) => state.showNotification);
  const now = useNow();
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  const key = JSON.stringify([file.name, authIndex]);
  const [read, setRead] = useState<ResetGrantStatusRead | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<{ key: string; selected: string | null } | null>(null);
  const lock = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    const version = ++generation.current;
    setRead(null);
    if (!readUpstream || disabled || !sessionActive || !authIndex) return;
    // A remount reuses the read for the same fetched state; a reload after spending reads fresh.
    const restoreRemembered = () => {
      const remembered = reload === 0 ? recallResetGrantRead(refreshToken, authIndex) : undefined;
      if (!remembered) return false;
      if ('status' in remembered) setRead(remembered);
      setMessage('status' in remembered ? '' : remembered.message);
      return true;
    };
    if (restoreRemembered()) return;
    let cancelled = false;
    const sameSession = () => session === apiClient.getConnectionRevision();
    const current = () => !cancelled && version === generation.current && sameSession();
    const cancelRead = scheduleResetGrantRead(() => {
      // An earlier mount's read may have finished during the delay.
      if (restoreRemembered()) return;
      const readAtMs = Date.now();
      void readResetGrantsForCard(authIndex).then(
        (landed) => {
          // Remember even after unmount so a remount does not read again.
          if (sameSession()) rememberResetGrantRead(refreshToken, landed);
          if (current()) {
            setRead(landed);
            setMessage('');
          }
        },
        (error: unknown) => {
          const message =
            error instanceof AnthropicResetGrantError && error.code === 'rate_limited'
              ? 'rate_limited'
              : 'read_error';
          if (sameSession()) rememberResetGrantRead(refreshToken, { message, readAtMs });
          if (current()) setMessage(message);
        }
      );
    }, current);
    return () => {
      cancelled = true;
      cancelRead();
      generation.current += 1;
    };
  }, [authIndex, key, readUpstream, disabled, sessionActive, session, refreshToken, reload]);

  const status = newestResetGrants(read, file);
  const enabled = readUpstream || file.bankedResets?.claude !== undefined;
  const operation = resetGrantOperations.inspect(key);
  const pending = operation && !operation.code ? operation : undefined;
  const grants = [...(status?.grants ?? [])];
  if (pending && !grants.some((grant) => grant.id === pending.grantId)) grants.push(pending.grant);
  const expired = Boolean(pending && now - pending.createdAt >= RETRY_WINDOW_MS);
  const blocked = !enabled || disabled || !sessionActive || !authIndex || busy || expired;
  const canRedeemGrant = (grantId: unknown) =>
    !blocked && canChooseResetGrant(status, pending?.grantId, grantId, now);
  const open = Boolean(dialog && dialog.key === key && sessionActive && enabled);
  const selected = open ? (dialog?.selected ?? null) : null;
  const confirm = async () => {
    if (!open || !selected || !canRedeemGrant(selected) || lock.current || !authIndex) return;
    const version = generation.current;
    const current = () =>
      session === apiClient.getConnectionRevision() && version === generation.current;
    if (!current() || useAuthStore.getState().connectionStatus !== 'connected') return;
    lock.current = true;
    setBusy(true);
    try {
      const answer = await resetGrantOperations.run(key, authIndex, selected);
      const spent =
        !answer.unresolved &&
        (answer.code === 'reset' ||
          answer.code === 'already_used' ||
          answer.code === 'cooldown_clear_failed');
      if (spent) markResetSpent(authIndex, file.bankedResets, session);
      if (!current()) return;
      if (spent) setDialog(null);
      showNotification(
        answer.code === 'cooldown_clear_failed'
          ? t('auth_files.cooldown_reset_failed', {
              name: file.name,
              message: t('common.unknown_error'),
            })
          : t(`claude_reset.${answer.unresolved ? 'unknown' : answer.code}`),
        !answer.unresolved && (answer.code === 'reset' || answer.code === 'already_used')
          ? 'success'
          : 'error'
      );
    } catch (error: unknown) {
      if (!current()) return;
      const unresolved = resetGrantOperations.inspect(key);
      showNotification(
        t(
          unresolved && !unresolved.code
            ? 'claude_reset.unknown'
            : resetGrantFailureMessageKey(error),
          {
            code: error instanceof ResetGrantPreflightError ? error.reason : '',
          }
        ),
        'error'
      );
    } finally {
      lock.current = false;
      // A concurrent page-wide refresh can invalidate this read generation.
      // Release the local lock regardless, but never refresh a replacement account.
      setBusy(false);
      setReload((value) => value + 1);
      if (current()) onRefresh();
    }
  };
  return {
    count: status?.grants.reduce((sum, grant) => sum + grant.resetsLeft, 0) ?? null,
    grants,
    loading: !status && !message && !pending,
    open,
    selected,
    openDialog: () => {
      if (!blocked && !lock.current) setDialog({ key, selected: null });
    },
    closeDialog: () => {
      if (!lock.current) setDialog(null);
    },
    selectGrant: (grantId: string) => {
      if (open && canRedeemGrant(grantId) && !lock.current) setDialog({ key, selected: grantId });
    },
    blocked,
    buttonLabel: pending ? 'retry' : 'use',
    pendingGrantId: pending?.grantId,
    canRedeemGrant,
    busy,
    confirm,
    message: pending ? (expired ? 'expired' : 'unknown') : status ? '' : message,
  };
}
