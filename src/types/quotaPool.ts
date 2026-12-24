/**
 * Pooled quota and routing preference types.
 *
 * The proxy derives these from real upstream responses held in memory; every
 * field is optional on the wire and absent on older backends.
 */

import type { AnthropicResetGrantStatus } from '@/services/api/claudeResetGrants';
import type { CodexResetCreditsSummary } from '@/utils/quota/resetCredits';

/** One upstream rate-limit window (Claude `5h`/`7d`, Codex `primary`/`secondary`). */
export interface QuotaWindow {
  name: string;
  /** Window length in minutes; null when the upstream did not report it. */
  windowMinutes: number | null;
  /** Reset instant (epoch ms); null when unknown. */
  resetAtMs: number | null;
  /** Raw upstream status such as `allowed`, `allowed_warning` or `rejected`; '' when unknown. */
  status: string;
  /** Used share of the window, 0-100; null when unknown. */
  usedPercent: number | null;
}

/** The long (>= 24h) window reset that soonest-reset routing ranks on. */
export interface QuotaResetInfo {
  resetAtMs: number;
  window: string;
  windowMinutes: number | null;
  observedAtMs: number | null;
}

/** Manual resets of an account as the proxy last read them upstream. */
export interface BankedResetSnapshot {
  observedAtMs: number;
  /** When this browser asked for the credential list that carried the snapshot. */
  requestedAtMs?: number;
  /** The proxy uses a reset by itself shortly before it expires. */
  autoUse: boolean;
  codex?: CodexResetCreditsSummary;
  claude?: AnthropicResetGrantStatus;
}

/** Mutually exclusive token buckets: input tokens exclude cache reads and writes. */
export interface TokenUsageTotals {
  requests: number;
  failed: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface TokenUsageSnapshot {
  currentHour: TokenUsageTotals;
  last24h: TokenUsageTotals;
}

export interface RoutingPreferenceCandidate {
  rank: number;
  id: string;
  authIndex: string;
  name: string;
  available: boolean;
  disabled: boolean;
  preferred: boolean;
  email: string;
  resetAtMs: number | null;
  window: string;
}

export interface RoutingPreferenceProvider {
  provider: string;
  /** '' when no available account has a known reset (routing round-robins among unknowns). */
  preferredId: string;
  candidates: RoutingPreferenceCandidate[];
}

export interface RoutingPreference {
  strategy: string;
  strategyActive: boolean;
  sessionAffinity: boolean;
  sessionAffinityRebindOn: string;
  generatedAtMs: number | null;
  providers: RoutingPreferenceProvider[];
}

/** One recorded observation of an account's quota windows (`GET /quota/history`). */
export interface QuotaHistoryPoint {
  /** Observation instant (epoch ms). */
  tMs: number;
  windows: QuotaWindow[];
}

export interface QuotaHistoryAccount {
  id: string;
  authIndex: string;
  name: string;
  email: string;
  disabled: boolean;
  /** Ascending by `tMs`. */
  points: QuotaHistoryPoint[];
}

export interface QuotaHistoryProvider {
  provider: string;
  accounts: QuotaHistoryAccount[];
}

export interface QuotaHistory {
  generatedAtMs: number | null;
  retentionHours: number | null;
  providers: QuotaHistoryProvider[];
}
