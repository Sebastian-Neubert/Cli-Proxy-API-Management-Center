/**
 * Banked resets per pool account: Codex reset credits from the fetched quota and Claude
 * reset grants from the card's grant read. Lanes draw each one at its expiry.
 */

import type { AnthropicResetGrantStatus } from '@/services/api/claudeResetGrants';
import { parseIsoToMs } from '@/utils/quota';
import type { PoolProvider } from './logic';

export interface BankedReset {
  id: string;
  /** Upstream grant label (Claude); empty when the provider has none. */
  label: string;
  /** 1-based position in the account's list, for a fallback label. */
  index: number;
  expiresAtMs: number;
  grantedAtMs: number | null;
  /** Resets left and total in a multi-reset grant (Claude); null for single credits. */
  left: number | null;
  total: number | null;
}

export interface BankedResetMark extends BankedReset {
  leftPercent: number;
}

type CreditLike = {
  id?: string;
  status?: string;
  expiresAt?: string | null;
  grantedAt?: string | null;
};

const byExpiry = (a: BankedReset, b: BankedReset) => a.expiresAtMs - b.expiresAtMs;

/** Unspent resets with a known expiry, soonest first. */
export function bankedResetsOf(
  provider: PoolProvider,
  quota: unknown,
  grants: AnthropicResetGrantStatus | null
): BankedReset[] {
  if (provider === 'codex') {
    const state = quota as { status?: string; rateLimitResetCredits?: CreditLike[] } | undefined;
    if (state?.status !== 'success') return [];
    return (state.rateLimitResetCredits ?? [])
      .map((credit, index): BankedReset | null => {
        if (credit.status !== 'available') return null;
        const expiresAtMs = parseIsoToMs(credit.expiresAt);
        if (expiresAtMs === null) return null;
        return {
          id: credit.id || `credit-${index}`,
          label: '',
          index: index + 1,
          expiresAtMs,
          grantedAtMs: parseIsoToMs(credit.grantedAt),
          left: null,
          total: null,
        };
      })
      .filter((reset): reset is BankedReset => reset !== null)
      .sort(byExpiry);
  }
  return (grants?.grants ?? [])
    .map((grant, index): BankedReset | null => {
      const expiresAtMs = parseIsoToMs(grant.endsAt);
      if (grant.resetsLeft <= 0 || expiresAtMs === null) return null;
      return {
        id: grant.id,
        label: grant.label,
        index: index + 1,
        expiresAtMs,
        grantedAtMs: parseIsoToMs(grant.startsAt),
        left: grant.resetsLeft,
        total: grant.resetsTotal,
      };
    })
    .filter((reset): reset is BankedReset => reset !== null)
    .sort(byExpiry);
}

/**
 * Place unexpired resets on the visible span. Expiries past its end are returned
 * separately so the lane can point at them instead of dropping them.
 */
export function projectBankedResets(
  resets: readonly BankedReset[],
  startMs: number,
  endMs: number,
  nowMs: number
): { marks: BankedResetMark[]; later: BankedReset[] } {
  const span = endMs - startMs;
  const live = resets.filter((reset) => reset.expiresAtMs > nowMs);
  if (span <= 0) return { marks: [], later: [] };
  return {
    marks: live
      .filter((reset) => reset.expiresAtMs >= startMs && reset.expiresAtMs < endMs)
      .map((reset) => ({ ...reset, leftPercent: ((reset.expiresAtMs - startMs) / span) * 100 })),
    later: live.filter((reset) => reset.expiresAtMs >= endMs),
  };
}
