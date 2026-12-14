// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Coinalyze history helpers shared by the orderflow routes.
 *
 * Funding-rate history is OHLC (t, o, h, l, c). The rate at the end of the
 * bucket is `c`. There is no `v` on that payload — reading `v` yields 0.
 * Rates are tiny decimals (about 1e-4), so values stay as full floats.
 */

export const COINALYZE_INTERVALS = [
  '1min',
  '5min',
  '15min',
  '30min',
  '1hour',
  '2hour',
  '4hour',
  '6hour',
  '12hour',
  'daily',
] as const;

export type CoinalyzeInterval = (typeof COINALYZE_INTERVALS)[number];

export const DEFAULT_COINALYZE_INTERVAL: CoinalyzeInterval = '4hour';

const INTERVAL_ALIASES: Record<string, CoinalyzeInterval> = {
  '1m': '1min',
  '1min': '1min',
  '5m': '5min',
  '5min': '5min',
  '15m': '15min',
  '15min': '15min',
  '30m': '30min',
  '30min': '30min',
  '1h': '1hour',
  '60m': '1hour',
  '1hour': '1hour',
  '2h': '2hour',
  '2hour': '2hour',
  '4h': '4hour',
  '4hour': '4hour',
  '6h': '6hour',
  '6hour': '6hour',
  '12h': '12hour',
  '12hour': '12hour',
  '1d': 'daily',
  '24h': 'daily',
  'd': 'daily',
  '1day': 'daily',
  'daily': 'daily',
};

/** Map a request interval onto a Coinalyze interval. Missing or unknown values use 4hour. */
export function toCoinalyzeInterval(input: unknown): CoinalyzeInterval {
  const raw = Array.isArray(input) ? input[0] : input;
  if (typeof raw !== 'string') return DEFAULT_COINALYZE_INTERVAL;
  const key = raw.trim().toLowerCase();
  if (!key) return DEFAULT_COINALYZE_INTERVAL;
  return INTERVAL_ALIASES[key] ?? DEFAULT_COINALYZE_INTERVAL;
}

/** Parse a history field without truncating fractional funding rates. */
function finiteDecimal(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Funding rate for one history point.
 * Prefer the OHLC close. Fall back to fields other providers use (`v`, `fr`).
 * An explicit 0 close stays 0; it is not replaced by a later field.
 */
export function fundingHistoryValue(point: unknown): number {
  if (!point || typeof point !== 'object') return 0;
  const row = point as Record<string, unknown>;
  for (const key of ['c', 'v', 'fr', 'fundingRate', 'value']) {
    const value = finiteDecimal(row[key]);
    if (value !== undefined) return value;
  }
  return 0;
}
