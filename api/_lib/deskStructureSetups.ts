// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Price Grok's desk scenarios against swing structure on one candle snapshot.
 * This module does not invent trades. Stops sit one tick beyond a real swing.
 * A swing closer than half the 1h ATR is noise, so the stop walks to the next
 * swing — never a fixed percent and never "origin plus half an ATR". If the
 * nearest opposing level misses the R:R gate, the target steps to the next real
 * level. The best Grok candidate is still returned when it misses the gate,
 * labelled not a trade.
 */

export type DeskBar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
};

export type StructureLevel = {
  price: number;
  kind: 'high' | 'low';
  time: number;
  source: string;
};

export type DeskSetup = {
  direction: 'LONG' | 'SHORT';
  entry: number;
  stopLoss: number;
  targets: number[];
  riskRewardRatio: number;
  tradeable: boolean;
  grade: string;
  reasoning: string;
  triggerZone: string;
  entryZone: string;
  entryConfirmType: 'reclaim';
  entryConfirmLevel: number;
  entryConfirmRationale: string;
  confluenceSignals: string[];
  slRationale: string;
  tp1Rationale: string;
  htfRelationship: 'with-trend' | 'counter-trend';
  primaryTF: string;
  steppedTarget: boolean;
  nearestRr: number;
};

export const MIN_STOP_ATR_MULTIPLE = 0.5;

export function inferTick(price: number): number {
  const abs = Math.abs(price);
  if (!(abs > 0) || !Number.isFinite(abs)) return 0.0001;
  const exp = Math.floor(Math.log10(abs));
  return 10 ** (exp - 4);
}

export function formatDeskPrice(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toFixed(2);
  if (abs >= 1) return n.toFixed(4);
  return n.toFixed(6);
}

export function averageTrueRange(bars: DeskBar[], period = 14): number {
  if (!bars || bars.length < period + 1) return 0;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1].close;
    trs.push(Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prev),
      Math.abs(bars[i].low - prev),
    ));
  }
  const slice = trs.slice(-period);
  if (!slice.length) return 0;
  return slice.reduce((sum, value) => sum + value, 0) / slice.length;
}

export function collectStructureLevels(
  bars: DeskBar[],
  source: string,
  lookback = 3,
): StructureLevel[] {
  if (!bars || bars.length < lookback * 2 + 1) return [];
  const levels: StructureLevel[] = [];
  for (let i = lookback; i < bars.length - lookback; i++) {
    const window = bars.slice(i - lookback, i + lookback + 1);
    const others = window.filter((_, idx) => idx !== lookback);
    const high = bars[i].high;
    const low = bars[i].low;
    if (high > Math.max(...others.map((bar) => bar.high))) {
      levels.push({ price: high, kind: 'high', time: bars[i].time, source: `${source} swing` });
    }
    if (low < Math.min(...others.map((bar) => bar.low))) {
      levels.push({ price: low, kind: 'low', time: bars[i].time, source: `${source} swing` });
    }
  }
  return levels;
}

function dedupeLevels(levels: StructureLevel[], tick: number): StructureLevel[] {
  const kept: StructureLevel[] = [];
  for (const level of levels) {
    const twin = kept.find((existing) =>
      existing.kind === level.kind && Math.abs(existing.price - level.price) <= tick,
    );
    if (!twin) kept.push(level);
  }
  return kept;
}

function roundRr(value: number): number {
  return Math.round(value * 100) / 100;
}

function gradeFor(rr: number, tradeable: boolean): string {
  if (!tradeable) return 'C';
  if (rr >= 2.5) return 'A';
  if (rr >= 2) return 'B';
  return 'C';
}

export function buildSetupAtEntry(input: {
  direction: 'LONG' | 'SHORT';
  entry: number;
  entrySource: string;
  spot: number;
  levels: StructureLevel[];
  atr1h: number;
  minRiskReward: number;
  minStopAtrMultiple?: number;
  reasoning?: string;
  htfRelationship?: 'with-trend' | 'counter-trend';
}): DeskSetup | null {
  const {
    direction,
    entry,
    entrySource,
    levels,
    atr1h,
    minRiskReward,
  } = input;
  if (!(entry > 0) || !(atr1h > 0) || !(minRiskReward > 0)) return null;
  const tick = inferTick(entry);
  const minDist = atr1h * (input.minStopAtrMultiple ?? MIN_STOP_ATR_MULTIPLE);
  const long = direction === 'LONG';

  const stops = levels
    .filter((level) => long
      ? level.kind === 'low' && level.price <= entry + tick * 0.5
      : level.kind === 'high' && level.price >= entry - tick * 0.5)
    .sort((a, b) => long ? b.price - a.price : a.price - b.price);

  let stopLevel: StructureLevel | null = null;
  let stop = 0;
  for (const level of stops) {
    const candidate = long ? level.price - tick : level.price + tick;
    if (long ? candidate >= entry : candidate <= entry) continue;
    if (Math.abs(entry - candidate) + 1e-9 < minDist) continue;
    stopLevel = level;
    stop = candidate;
    break;
  }
  if (!stopLevel) return null;

  const targets = levels
    .filter((level) => long
      ? level.kind === 'high' && level.price > entry + tick
      : level.kind === 'low' && level.price < entry - tick)
    .sort((a, b) => long ? a.price - b.price : b.price - a.price);
  if (!targets.length) return null;

  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return null;

  let chosen = targets[0];
  let chosenRr = 0;
  let stepped = false;
  const nearestRr = roundRr(Math.abs(targets[0].price - entry) / risk);
  for (let i = 0; i < targets.length; i++) {
    const rr = Math.abs(targets[i].price - entry) / risk;
    const rounded = roundRr(rr);
    if (rounded >= minRiskReward) {
      chosen = targets[i];
      chosenRr = rounded;
      stepped = i > 0;
      break;
    }
    if (rounded > chosenRr) {
      chosen = targets[i];
      chosenRr = rounded;
      stepped = i > 0;
    }
  }
  if (!(chosenRr > 0)) return null;

  const tradeable = chosenRr >= minRiskReward;
  const next = targets[targets.indexOf(chosen) + 1];
  const walked = Math.abs(stopLevel.price - entry) > tick * 2;
  const slRationale = walked
    ? `Stop is one tick beyond the ${stopLevel.source} ${stopLevel.kind} at ${formatDeskPrice(stopLevel.price)}. The nearer swing was inside half the 1h ATR, so it was not used.`
    : `Stop is one tick beyond the ${stopLevel.source} ${stopLevel.kind} at ${formatDeskPrice(stopLevel.price)}.`;
  const tp1Rationale = stepped
    ? `Nearest opposing level was ${nearestRr.toFixed(2)}R, under ${minRiskReward}R, so TP1 is the next ${chosen.source} ${chosen.kind} at ${formatDeskPrice(chosen.price)} (${chosenRr.toFixed(2)}R).`
    : `TP1 is the opposing ${chosen.source} ${chosen.kind} at ${formatDeskPrice(chosen.price)} (${chosenRr.toFixed(2)}R).`;
  const head = tradeable
    ? `${direction} structure candidate clears ${minRiskReward}R.`
    : `Not a trade. Best structure candidate is ${chosenRr.toFixed(2)}R, below the ${minRiskReward}R gate.`;
  const reasoning = [head, slRationale, tp1Rationale, input.reasoning].filter(Boolean).join(' ');
  const zone = `${entrySource} ${formatDeskPrice(entry)}`;

  return {
    direction,
    entry,
    stopLoss: stop,
    targets: next ? [chosen.price, next.price] : [chosen.price],
    riskRewardRatio: chosenRr,
    tradeable,
    grade: gradeFor(chosenRr, tradeable),
    reasoning,
    triggerZone: zone,
    entryZone: zone,
    entryConfirmType: 'reclaim',
    entryConfirmLevel: entry,
    entryConfirmRationale: 'Tag the level, then close back through it before the scenario is confirmed.',
    confluenceSignals: [
      'swing stop',
      'opposing swing target',
      ...(stepped ? ['next opposing level'] : []),
    ],
    slRationale,
    tp1Rationale,
    htfRelationship: input.htfRelationship ?? 'with-trend',
    primaryTF: '1h',
    steppedTarget: stepped,
    nearestRr,
  };
}

function awayFromSpot(price: number, spot: number, atr1h: number): boolean {
  const minAway = Math.max(atr1h * 0.15, inferTick(spot) * 2);
  return Math.abs(price - spot) > minAway;
}

function snapModelEntry(
  direction: 'LONG' | 'SHORT',
  modelEntry: number,
  spot: number,
  levels: StructureLevel[],
  atr1h: number,
): StructureLevel | null {
  const tick = inferTick(spot);
  const maxDist = Math.max(atr1h * 0.5, tick * 5);
  const near = levels
    .filter((level) => Math.abs(level.price - modelEntry) <= maxDist)
    .filter((level) => awayFromSpot(level.price, spot, atr1h))
    .sort((a, b) => Math.abs(a.price - modelEntry) - Math.abs(b.price - modelEntry));
  if (!near.length) return null;
  // Prefer a level on the correct side of spot for this direction, but keep either kind.
  const sided = near.find((level) => direction === 'LONG'
    ? level.price <= spot || level.kind === 'high'
    : level.price >= spot || level.kind === 'low');
  return sided ?? near[0];
}

function parseModelEntry(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = parseFloat(String(value ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Keep Grok's trigger when it sits on this snapshot. Drop a different price regime. */
export function resolveGrokEntry(
  direction: 'LONG' | 'SHORT',
  modelEntry: number,
  spot: number,
  levels: StructureLevel[],
  atr1h: number,
): { entry: number; source: string } | null {
  const snapped = snapModelEntry(direction, modelEntry, spot, levels, atr1h);
  if (snapped) return { entry: snapped.price, source: snapped.source };
  if (!(modelEntry > 0) || !(spot > 0)) return null;
  const prices = [spot, ...levels.map((level) => level.price)];
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  if (modelEntry < low * 0.8 || modelEntry > high * 1.2) return null;
  if (!awayFromSpot(modelEntry, spot, atr1h)) return null;
  return { entry: modelEntry, source: 'Grok trigger' };
}

export function finalizeDeskTrades(input: {
  modelTrades?: Array<Record<string, unknown>>;
  spot: number;
  atr1h?: number;
  bars1h: DeskBar[];
  barsHigher?: DeskBar[];
  higherTimeframe?: string;
  minRiskReward?: number;
  swingLookback?: number;
}): { trades: DeskSetup[]; watchOnly: boolean } {
  const minRiskReward = input.minRiskReward ?? 1.5;
  const atr1h = input.atr1h && input.atr1h > 0 ? input.atr1h : averageTrueRange(input.bars1h);
  const spot = input.spot;
  if (!(spot > 0) || !(atr1h > 0)) return { trades: [], watchOnly: false };

  const tick = inferTick(spot);
  const levels = dedupeLevels([
    ...collectStructureLevels(input.bars1h, '1h', input.swingLookback ?? 3),
    ...collectStructureLevels(input.barsHigher ?? [], input.higherTimeframe || 'htf', Math.max(2, (input.swingLookback ?? 3) - 1)),
  ], tick);

  const pool: DeskSetup[] = [];
  for (const trade of input.modelTrades ?? []) {
    const dir = String(trade.direction || '').toUpperCase();
    if (dir !== 'LONG' && dir !== 'SHORT') continue;
    const resolved = resolveGrokEntry(dir, parseModelEntry(trade.entry), spot, levels, atr1h);
    if (!resolved) continue;
    const relationship = trade.htfRelationship === 'counter-trend' || trade.htfRelationship === 'with-trend'
      ? trade.htfRelationship
      : 'with-trend';
    const grokNote = typeof trade.reasoning === 'string' && trade.reasoning.trim()
      ? `Grok scenario. ${trade.reasoning.trim()}`
      : 'Grok scenario.';
    const setup = buildSetupAtEntry({
      direction: dir,
      entry: resolved.entry,
      entrySource: resolved.source,
      spot,
      levels,
      atr1h,
      minRiskReward,
      reasoning: grokNote,
      htfRelationship: relationship,
    });
    if (setup) pool.push(setup);
  }

  const deduped: DeskSetup[] = [];
  for (const setup of pool) {
    const key = `${setup.direction}:${setup.entry.toFixed(6)}:${setup.stopLoss.toFixed(6)}:${setup.targets[0]}`;
    const idx = deduped.findIndex((existing) =>
      `${existing.direction}:${existing.entry.toFixed(6)}:${existing.stopLoss.toFixed(6)}:${existing.targets[0]}` === key,
    );
    if (idx === -1) {
      deduped.push(setup);
      continue;
    }
    const prev = deduped[idx];
    if (setup.reasoning.length > prev.reasoning.length) deduped[idx] = setup;
  }

  const tradeable = deduped
    .filter((setup) => setup.tradeable)
    .sort((a, b) => b.riskRewardRatio - a.riskRewardRatio);
  const byDir = new Map<string, DeskSetup>();
  for (const setup of tradeable) {
    if (!byDir.has(setup.direction)) byDir.set(setup.direction, setup);
  }
  const chosen = [...byDir.values()].sort((a, b) => b.riskRewardRatio - a.riskRewardRatio).slice(0, 2);
  if (chosen.length) return { trades: chosen, watchOnly: false };

  const watch = deduped
    .filter((setup) => !setup.tradeable)
    .sort((a, b) => b.riskRewardRatio - a.riskRewardRatio)[0];
  if (!watch) return { trades: [], watchOnly: false };
  return { trades: [watch], watchOnly: true };
}
