/**
 * Account lanes under the pool chart: each account's quota windows projected onto the
 * chart's time range, so the bars line up with the pooled curve above them.
 * Pure and clock-free (`nowMs` is passed in).
 */

import type { QuotaWindow } from '@/types/quotaPool';
import { usedFillWithinBar, windowsIn } from '../quotaTimelineModel';
import { longWindowOf, nominalMinutes, windowTone, type WindowTone } from './logic';

const MINUTE_MS = 60_000;

/** One window occurrence, clipped to the visible range. */
export interface LaneBar {
  startMs: number;
  endMs: number;
  /** Share of the visible range, 0..100. */
  leftPercent: number;
  widthPercent: number;
  state: 'past' | 'live' | 'next';
  /** Remaining percent; only known for the reported current window. */
  remainingPercent: number | null;
  /** Used share drawn inside the clipped bar, 0..100; null when unknown. */
  usedFillPercent: number | null;
}

/** Remaining percent of a window (0..100), or null when the upstream gave no usage. */
export function remainingOf(window: QuotaWindow): number | null {
  if (window.usedPercent === null) return null;
  return Math.min(100, Math.max(0, 100 - window.usedPercent));
}

/**
 * Every occurrence of `window` inside [startMs, endMs]: earlier periods as `past`, the
 * reported period as `live` and later periods as `next`. Needs a known reset and length.
 */
export function projectWindowBars(
  window: QuotaWindow | null,
  startMs: number,
  endMs: number,
  nowMs: number
): LaneBar[] {
  if (!window || window.resetAtMs === null || !(window.windowMinutes && window.windowMinutes > 0)) {
    return [];
  }
  const span = endMs - startMs;
  if (!(span > 0)) return [];
  const anchor = window.resetAtMs;
  const toPercent = (ms: number) => ((ms - startMs) / span) * 100;
  // The reported usage belongs to the window ending at the anchor, and only while it runs.
  const reported = anchor > nowMs ? remainingOf(window) : null;

  return windowsIn(anchor, window.windowMinutes * MINUTE_MS, startMs, endMs)
    .map((occurrence): LaneBar | null => {
      const left = Math.max(0, toPercent(occurrence.startMs));
      const right = Math.min(100, toPercent(occurrence.endMs));
      if (right <= left) return null;
      const state: LaneBar['state'] =
        occurrence.endMs <= nowMs ? 'past' : occurrence.startMs <= nowMs ? 'live' : 'next';
      const remaining = state === 'live' && occurrence.endMs === anchor ? reported : null;
      return {
        startMs: occurrence.startMs,
        endMs: occurrence.endMs,
        leftPercent: left,
        widthPercent: right - left,
        state,
        remainingPercent: remaining,
        usedFillPercent: usedFillWithinBar(
          occurrence.startMs,
          occurrence.endMs,
          startMs,
          endMs,
          remaining
        ),
      };
    })
    .filter((bar): bar is LaneBar => bar !== null);
}

/**
 * Display tone of a window: the upstream status wins; without one the remaining share
 * decides, so a window that reports usage but no status still reads at a glance.
 */
export function meterTone(window: QuotaWindow): WindowTone {
  const tone = windowTone(window.status);
  if (tone !== 'unknown') return tone;
  const remaining = remainingOf(window);
  if (remaining === null) return 'unknown';
  if (remaining <= 0) return 'limited';
  return remaining <= 20 ? 'warning' : 'ok';
}

/** Codex names its windows by position, which says nothing about their length. */
const isPositionalName = (name: string) => !name || name === 'primary' || name === 'secondary';

/**
 * What identifies a window across accounts: its own name, or the length behind a positional
 * name. A plan without a 5-hour window reports the weekly one as `primary`, so positions
 * must not decide which windows share a column.
 */
export function windowIdentity(window: QuotaWindow): { name: string; key: string } {
  const minutes = nominalMinutes(window.windowMinutes);
  return isPositionalName(window.name) && minutes !== null
    ? { name: '', key: `length:${minutes}` }
    : { name: window.name, key: window.name };
}

export interface LaneColumn {
  /** Matches `windowIdentity(window).key`. */
  key: string;
  /** Empty when the window is identified by its length alone. */
  name: string;
  windowMinutes: number | null;
}

/**
 * Window columns shared by all lanes of one chart: every window once, shortest window
 * first, so the same window sits at the same spot in every lane.
 */
export function laneColumns(windowLists: readonly (readonly QuotaWindow[])[]): LaneColumn[] {
  const columns = new Map<string, LaneColumn>();
  for (const windows of windowLists) {
    for (const window of windows) {
      const { key, name } = windowIdentity(window);
      if (!columns.has(key)) {
        columns.set(key, { key, name, windowMinutes: window.windowMinutes });
      }
    }
  }
  return [...columns.values()].sort(
    (left, right) =>
      (left.windowMinutes ?? Number.POSITIVE_INFINITY) -
        (right.windowMinutes ?? Number.POSITIVE_INFINITY) || left.name.localeCompare(right.name)
  );
}

export type LabelPlacement = 'inside-end' | 'inside-start' | 'after' | 'before';

interface Span {
  leftPercent: number;
  widthPercent: number;
}

/** Breathing room between a label and anything next to it, in pixels. */
const LABEL_GAP_PX = 8;

/**
 * Where a bar's label fits without crossing any of `obstacles` (the "now" line, banked
 * reset pins): inside the bar right-aligned, inside left-aligned, just after the bar or just
 * before it. Null when nothing fits; the bar tooltip still carries the text. Without a known
 * track width the label keeps its default spot inside the bar.
 */
export function placeBarLabel(
  bar: Span,
  obstacles: readonly Span[],
  labelPx: number,
  trackPx: number
): LabelPlacement | null {
  if (!(trackPx > 0)) return 'inside-end';
  const px = (percent: number) => (percent / 100) * trackPx;
  const barLeft = px(bar.leftPercent);
  const barRight = px(bar.leftPercent + bar.widthPercent);
  const gap = LABEL_GAP_PX;
  const candidates: [LabelPlacement, number, number, number][] = [
    // [placement, label left, allowed min, allowed max]
    ['inside-end', barRight - gap - labelPx, barLeft + gap, barRight - gap],
    ['inside-start', barLeft + gap, barLeft + gap, barRight - gap],
    ['after', barRight + gap, barRight + gap, trackPx],
    ['before', barLeft - gap - labelPx, 0, barLeft - gap],
  ];
  const clear = (left: number, right: number) =>
    obstacles.every((obstacle) => {
      const obstacleLeft = px(obstacle.leftPercent) - gap;
      const obstacleRight = px(obstacle.leftPercent + obstacle.widthPercent) + gap;
      return right <= obstacleLeft || left >= obstacleRight;
    });
  for (const [placement, left, min, max] of candidates) {
    const right = left + labelPx;
    if (left >= min && right <= max && clear(left, right)) return placement;
  }
  return null;
}

export interface AccountLane {
  long: QuotaWindow | null;
  bars: LaneBar[];
}

export function buildAccountLane(
  windows: readonly QuotaWindow[],
  startMs: number,
  endMs: number,
  nowMs: number
): AccountLane {
  const long = longWindowOf(windows);
  return { long, bars: projectWindowBars(long, startMs, endMs, nowMs) };
}
