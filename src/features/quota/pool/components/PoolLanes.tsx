/**
 * Account lanes under a provider's pool chart. Each lane is one account: routing rank,
 * badges, the enable switch and aligned columns with the remaining share per window and the
 * cache-read share (labelled once in a header row), above a track that draws its weekly
 * windows on the chart's own time axis, with banked resets pinned at their expiry. The full
 * quota card opens inline on demand.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { formatPercent } from '@/utils/format';
import { formatRelativeInstant } from '@/utils/quota';
import { isRuntimeOnlyAuthFile } from '@/features/authFiles/constants';
import { dayTicks, tickStride } from '../chartGeometry';
import {
  buildAccountLane,
  laneColumns,
  meterTone,
  placeBarLabel,
  remainingOf,
  windowIdentity,
  type LabelPlacement,
  type LaneBar,
} from '../lanes';
import { projectBankedResets, type BankedReset } from '../bankedResets';
import { cacheReadShare, windowLengthParts, type PoolAccount } from '../logic';
import { formatDuration, maskIdentity } from '../overviewFormat';
import { CHART_MARGIN } from './PoolOverviewChart';
import type { QuotaWindow } from '@/types/quotaPool';
import styles from '../QuotaPoolPage.module.scss';

export interface PoolLanesProps {
  accounts: readonly PoolAccount[];
  startMs: number;
  endMs: number;
  nowMs: number;
  color: string;
  showEmails: boolean;
  pending: ReadonlySet<string>;
  disableControls: boolean;
  onToggle: (account: PoolAccount, enabled: boolean) => void;
  /** Keys of accounts whose full quota card is open. */
  expanded: ReadonlySet<string>;
  onToggleExpanded: (account: PoolAccount) => void;
  /** Full quota card for an account; lanes without one offer no details toggle. */
  renderDetails?: (account: PoolAccount) => ReactNode;
  /** Unspent banked resets per account, in `accounts` order. */
  bankedResets?: readonly (readonly BankedReset[])[];
}

const MINUTE_MS = 60_000;
/** Rough width of the 11px reset label; only used to decide where it fits. */
const LABEL_CHAR_PX = 6.2;
/** Margin around the "now" line and reset pins that the reset label keeps clear of. */
const OBSTACLE_PAD_PERCENT = 0.4;
/** Room one day label ("Wed 16") needs below the track, gap included. */
const TICK_LABEL_PX = 44;

const labelStyle = (bar: LaneBar, placement: LabelPlacement): CSSProperties => {
  const right = bar.leftPercent + bar.widthPercent;
  switch (placement) {
    case 'inside-end':
      return { right: `calc(${100 - right}% + 8px)` };
    case 'inside-start':
      return { left: `calc(${bar.leftPercent}% + 8px)` };
    case 'after':
      return { left: `calc(${right}% + 8px)` };
    case 'before':
      return { right: `calc(${100 - bar.leftPercent}% + 8px)` };
  }
};

const barClass = (bar: LaneBar) =>
  bar.state === 'live' ? styles.laneBarLive : bar.state === 'next' ? styles.laneBarNext : '';

export function PoolLanes({
  accounts,
  startMs,
  endMs,
  nowMs,
  color,
  showEmails,
  pending,
  disableControls,
  onToggle,
  expanded,
  onToggleExpanded,
  renderDetails,
  bankedResets = [],
}: PoolLanesProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  // Track width in pixels, so the reset label can be placed where it actually fits.
  // Measured on a rendered track: narrow screens drop the chart-aligned side columns.
  const listRef = useRef<HTMLUListElement>(null);
  const [trackPx, setTrackPx] = useState(0);
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const measure = () =>
      setTrackPx(list.querySelector<HTMLElement>(`.${styles.laneTrack}`)?.clientWidth ?? 0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' }),
    [locale]
  );
  // Weekly spans start and end on the same weekday, so their tooltips carry the date.
  const spanFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }),
    [locale]
  );
  const dayFormat = useMemo(
    () => ({
      weekday: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
      day: new Intl.DateTimeFormat(locale, { day: 'numeric' }),
    }),
    [locale]
  );
  const rangeMs = Math.max(1, endMs - startMs);
  const toPercent = (tMs: number) => ((tMs - startMs) / rangeMs) * 100;
  // Day ticks; every stride-th one is labeled, like the chart axis, if the label fits.
  const tickStep = tickStride(trackPx, rangeMs, TICK_LABEL_PX);
  const ticks = dayTicks(startMs, endMs).map((tMs, index) => {
    const left = toPercent(tMs);
    const fits = (left / 100) * trackPx + TICK_LABEL_PX <= trackPx;
    const date = new Date(tMs);
    return {
      left,
      label:
        index % tickStep === 0 && fits
          ? `${dayFormat.weekday.format(date)} ${dayFormat.day.format(date)}`
          : '',
    };
  });
  const nowPercent = nowMs >= startMs && nowMs <= endMs ? toPercent(nowMs) : null;
  const unknown = t('quota_pool.unknown');
  const columns = useMemo(
    () => laneColumns(accounts.map((account) => account.windows)),
    [accounts]
  );
  const shares = accounts.map((account) => cacheReadShare(account.file.tokenUsage?.last24h));
  const hasCache = shares.some((share) => share !== null);

  const lengthLabel = (minutes: number | null) => {
    const parts = windowLengthParts(minutes);
    return parts ? t(`quota_pool.window_length_${parts.unit}`, { count: parts.value }) : '';
  };
  /** `5h` for a window identified by its length, otherwise the upstream name. */
  const windowLabel = (window: QuotaWindow | null) => {
    if (!window) return '';
    const { name } = windowIdentity(window);
    return name || lengthLabel(window.windowMinutes) || unknown;
  };
  const instant = (ms: number) => spanFormat.format(new Date(ms));
  const bankedResetTitle = (reset: BankedReset) =>
    [
      [
        t('quota_management.windows_reset_credit'),
        reset.label ||
          (reset.left === null
            ? t('codex_quota.reset_credit_number', { index: reset.index })
            : t('claude_reset.grant_number', { index: reset.index })),
        reset.left !== null && reset.total !== null
          ? t('claude_reset.count', { left: reset.left, total: reset.total })
          : null,
      ]
        .filter(Boolean)
        .join(' · '),
      reset.grantedAtMs !== null
        ? `${t('quota_management.windows_credit_granted')}: ${instant(reset.grantedAtMs)}`
        : null,
      `${t('quota_management.windows_credit_expires')}: ${instant(reset.expiresAtMs)} (${formatRelativeInstant(reset.expiresAtMs, nowMs, locale)})`,
    ]
      .filter(Boolean)
      .join('\n');
  const spanLabel = (bar: LaneBar) =>
    `${spanFormat.format(new Date(bar.startMs))} → ${spanFormat.format(new Date(bar.endMs))}`;

  return (
    <ul
      ref={listRef}
      className={styles.lanes}
      style={
        {
          '--lane-accent': color,
          '--lane-left': `${CHART_MARGIN.left}px`,
          '--lane-right': `${CHART_MARGIN.right}px`,
        } as CSSProperties
      }
      aria-label={t('quota_pool.windows_title')}
    >
      {(columns.length > 0 || hasCache) && (
        <li className={styles.laneHead} aria-hidden="true">
          <div className={styles.laneInfo}>
            <span className={styles.laneHeadTitle}>{t('quota_management.lane_metrics_title')}</span>
            <span className={styles.laneMetrics}>
              {columns.map((column) => {
                const length = lengthLabel(column.windowMinutes);
                return (
                  <span
                    key={column.key}
                    className={styles.laneMetric}
                    title={(column.name && length) || undefined}
                  >
                    {column.name || length || unknown}
                  </span>
                );
              })}
              {hasCache && (
                <span
                  className={styles.laneMetricCache}
                  title={t('quota_management.lane_cache_title')}
                >
                  {t('quota_management.lane_cache')}
                </span>
              )}
            </span>
            <span className={styles.laneActions} />
          </div>
        </li>
      )}
      {accounts.map((account, accountIndex) => {
        const { file, candidate, key } = account;
        const enabled = file.disabled !== true;
        const unavailable =
          enabled && (file.unavailable === true || candidate?.available === false);
        const lane = buildAccountLane(account.windows, startMs, endMs, nowMs);
        const share = shares[accountIndex];
        const banked = projectBankedResets(bankedResets[accountIndex] ?? [], startMs, endMs, nowMs);
        const laterTitle = banked.later.map(bankedResetTitle).join('\n\n');
        const windowByKey = new Map(
          account.windows.map((window) => [windowIdentity(window).key, window])
        );
        const email = (file.email ?? '').trim();
        const isOpen = expanded.has(key);
        const details = isOpen ? renderDetails?.(account) : null;
        const liveBar = lane.bars.find((bar) => bar.state === 'live') ?? null;
        const resetLabel = liveBar
          ? t('quota_management.lane_resets', { time: timeFormat.format(new Date(liveBar.endMs)) })
          : '';
        // The label keeps clear of the "now" line and the banked reset pins.
        const obstacles = [
          ...(nowPercent !== null ? [nowPercent] : []),
          ...banked.marks.map((mark) => mark.leftPercent),
        ].map((leftPercent) => ({
          leftPercent: leftPercent - OBSTACLE_PAD_PERCENT,
          widthPercent: 2 * OBSTACLE_PAD_PERCENT,
        }));
        const labelPlacement = liveBar
          ? placeBarLabel(liveBar, obstacles, resetLabel.length * LABEL_CHAR_PX, trackPx)
          : null;

        return (
          <li
            key={key}
            className={`${styles.lane} ${enabled ? '' : styles.laneDisabled}`}
            data-pool-account={key}
          >
            <span className={styles.laneRank}>
              {candidate ? t('quota_pool.rank', { rank: candidate.rank }) : ''}
            </span>
            <div className={styles.laneInfo}>
              <span
                className={styles.laneName}
                title={email && showEmails ? `${file.name}\n${email}` : file.name}
              >
                {file.name}
              </span>
              {email && (
                <span className={showEmails ? styles.laneEmail : styles.laneEmailMasked}>
                  {showEmails ? email : maskIdentity(email)}
                </span>
              )}
              {candidate?.preferred && (
                <span className={`${styles.badge} ${styles.badgePreferred}`}>
                  {t('quota_pool.badge_preferred')}
                </span>
              )}
              {!enabled && <span className={styles.badge}>{t('quota_pool.badge_disabled')}</span>}
              {unavailable && (
                <span className={`${styles.badge} ${styles.badgeWarning}`}>
                  {t('quota_pool.badge_unavailable')}
                </span>
              )}

              <span className={styles.laneMetrics}>
                {columns.map((column) => {
                  const window = windowByKey.get(column.key);
                  if (!window) {
                    return <span key={column.key} className={styles.laneMetric} />;
                  }
                  const remaining = remainingOf(window);
                  const tone = meterTone(window);
                  const name = windowLabel(window);
                  const length = lengthLabel(window.windowMinutes);
                  const resetAtMs =
                    window.resetAtMs !== null && window.resetAtMs > nowMs ? window.resetAtMs : null;
                  // The last minute still reads "1m" instead of "0m".
                  const untilReset =
                    resetAtMs === null
                      ? ''
                      : formatDuration(t, Math.max(MINUTE_MS, resetAtMs - nowMs));
                  const reset =
                    resetAtMs === null
                      ? t('quota_pool.window_reset_unknown')
                      : `${t('quota_management.lane_resets', {
                          time: timeFormat.format(new Date(resetAtMs)),
                        })} (${t('quota_pool.overview_in', { duration: untilReset })})`;
                  return (
                    <span
                      key={column.key}
                      className={`${styles.laneMetric} ${styles[`laneMetric_${tone}`]}`}
                      title={[
                        `${name}${length && length !== name ? ` (${length})` : ''}`,
                        t(`quota_pool.status_${tone}`),
                        reset,
                      ].join(' · ')}
                    >
                      <span className={styles.laneMetricLabel}>{name}</span>
                      <span className={styles.laneMetricBody}>
                        <span className={styles.laneMetricValues}>
                          <span>{remaining === null ? '–' : formatPercent(remaining, 0)}</span>
                          {untilReset && (
                            <span className={styles.laneMetricReset}>{untilReset}</span>
                          )}
                        </span>
                        <span className={styles.laneMeter} aria-hidden="true">
                          <span
                            className={styles.laneMeterFill}
                            style={{ width: `${remaining ?? 0}%` }}
                          />
                        </span>
                      </span>
                    </span>
                  );
                })}
                {hasCache && (
                  <span
                    className={styles.laneMetricCache}
                    title={t('quota_management.lane_cache_title')}
                  >
                    <span className={styles.laneMetricLabel}>
                      {t('quota_management.lane_cache')}
                    </span>
                    {share === null ? '–' : formatPercent(share * 100, 0)}
                  </span>
                )}
              </span>

              <span className={styles.laneActions}>
                {/* Disabled credentials have no quota card to show. */}
                {renderDetails && enabled && (
                  <button
                    type="button"
                    className={styles.laneDetailsButton}
                    aria-expanded={isOpen}
                    onClick={() => onToggleExpanded(account)}
                  >
                    {isOpen
                      ? t('quota_management.lane_details_hide')
                      : t('quota_management.lane_details')}
                  </button>
                )}
                {!isRuntimeOnlyAuthFile(file) && (
                  <ToggleSwitch
                    checked={enabled}
                    disabled={disableControls || pending.has(key)}
                    onChange={(value) => onToggle(account, value)}
                    ariaLabel={t('quota_pool.toggle_label', { name: file.name })}
                  />
                )}
              </span>
            </div>

            <div className={styles.laneTrack}>
              {ticks.map(({ left, label }) => (
                <span key={left} className={styles.laneTick} style={{ left: `${left}%` }}>
                  {label && <span className={styles.laneTickLabel}>{label}</span>}
                </span>
              ))}
              {nowPercent !== null && (
                <span className={styles.laneNow} style={{ left: `${nowPercent}%` }} />
              )}
              {lane.bars.length === 0 ? (
                <span className={styles.laneEmpty}>
                  {account.windows.length === 0
                    ? t('quota_pool.windows_empty')
                    : t('quota_management.lane_no_long_window')}
                </span>
              ) : (
                lane.bars.map((bar) => (
                  <span
                    key={bar.startMs}
                    className={`${styles.laneBar} ${barClass(bar)}`}
                    style={{ left: `${bar.leftPercent}%`, width: `${bar.widthPercent}%` }}
                    title={`${windowLabel(lane.long)} ${spanLabel(bar)}${
                      bar.remainingPercent !== null
                        ? `\n${t('quota_management.lane_remaining', {
                            value: formatPercent(bar.remainingPercent, 0),
                          })}`
                        : ''
                    }`}
                  >
                    {bar.usedFillPercent !== null && bar.usedFillPercent > 0 && (
                      <span
                        className={styles.laneBarFill}
                        style={{ width: `${bar.usedFillPercent}%` }}
                      />
                    )}
                  </span>
                ))
              )}
              {banked.marks.map((mark) => {
                const title = bankedResetTitle(mark);
                return (
                  <span
                    key={mark.id}
                    className={styles.laneBankedReset}
                    style={{ left: `${mark.leftPercent}%` }}
                    title={title}
                    role="img"
                    aria-label={title.split('\n').join(', ')}
                  />
                );
              })}
              {banked.later.length > 0 && (
                <span
                  className={styles.laneBankedResetLater}
                  title={laterTitle}
                  role="img"
                  aria-label={laterTitle.split('\n').filter(Boolean).join(', ')}
                />
              )}
              {liveBar && labelPlacement && (
                <span
                  className={styles.laneBarLabel}
                  style={labelStyle(liveBar, labelPlacement)}
                  aria-hidden="true"
                >
                  {resetLabel}
                </span>
              )}
            </div>

            {details && <div className={styles.laneDetails}>{details}</div>}
          </li>
        );
      })}
    </ul>
  );
}
