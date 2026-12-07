// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Swoop tool — predictive accumulation envelope from successive pivot slopes.
 */

export type SwoopState = 'idle' | 'armed' | 'slowing' | 'compressing' | 'release';

/** Profiles in the structure book. Swoop is one of them, not the book itself. */
export type SwoopBookPattern =
  | 'none'
  | 'swoop'
  | 'equal_compression'
  | 'down_compression'
  | 'channel';

export const SWOOP_BOOK_LABEL: Record<SwoopBookPattern, string> = {
  none: 'Idle',
  swoop: 'Swoop',
  equal_compression: 'Equal compression',
  down_compression: 'Down compression',
  channel: 'Channel',
};

export type SwoopLineStyle = 'solid' | 'dashed' | 'dotted';

export interface SwoopSettings {
  enabled: boolean;
  swingLength: number;
  minLowerHighs: number;
  /** Ignore reversals smaller than this percent so large spikes aren't drowned in 5-bar chop. */
  minPivotPct: number;
  showFan: boolean;
  showHud: boolean;
  showPivotLabels: boolean;
  topColor: string;
  bottomColor: string;
  fanColor: string;
  lineWidth: number;
  lineStyle: SwoopLineStyle;
  flattenThreshold: number;
}

export const DEFAULT_SWOOP_SETTINGS: SwoopSettings = {
  enabled: false,
  swingLength: 16,
  minLowerHighs: 2,
  minPivotPct: 0,
  showFan: true,
  showHud: true,
  showPivotLabels: true,
  topColor: '#f87171',
  bottomColor: '#fb7185',
  fanColor: '#fbbf24',
  lineWidth: 2,
  lineStyle: 'solid',
  flattenThreshold: 0.0002,
};

export interface SwoopPoint {
  index: number;
  time: number;
  price: number;
}

export interface SwoopSegment {
  start: SwoopPoint;
  end: SwoopPoint;
  slope: number;
  lengthBars: number;
}

/** Tape read for one confirmed LH–LH or LL–LL gap. */
export type SwoopGapStatus =
  | 'markdown'
  | 'absorption'
  | 'test'
  | 'divergence'
  | 'coil'
  | 'demand'
  | 'neutral';

export const SWOOP_GAP_LABEL: Record<SwoopGapStatus, string> = {
  markdown: 'selling',
  absorption: 'absorption',
  test: 'low-vol test',
  divergence: 'divergence',
  coil: 'coil',
  demand: 'demand',
  neutral: 'quiet',
};

export interface SwoopGapStat {
  side: 'top' | 'bottom';
  gapIndex: number;
  startTime: number;
  endTime: number;
  startPrice: number;
  endPrice: number;
  status: SwoopGapStatus;
  /** 0–100 accumulation-before-breakout score. */
  score: number;
  priceChangePct: number;
  slope: number;
  cvdChange: number;
  volume: number;
  volumeRatio: number | null;
  avgRange: number;
  rsiDelta: number | null;
  rsiEnd: number | null;
  stochEnd: number | null;
  upVolShare: number;
  bars: number;
  flags: string[];
  meanClose: number;
  downVol: number;
}

export interface SwoopSlopeBand {
  lo: number;
  mid: number;
  hi: number;
}

export interface SwoopFanRay {
  startTime: number;
  startPrice: number;
  endTime: number;
  endPrice: number;
  /** mid = last-leg angle (base). lo/hi = the single acceleration edge. */
  kind: 'lo' | 'mid' | 'hi';
  side: 'top' | 'bottom';
}

export interface SwoopDrawSegment {
  startTime: number;
  startPrice: number;
  endTime: number;
  endPrice: number;
  color: string;
  lineWidth: number;
  lineStyle: SwoopLineStyle;
  role: 'top' | 'bottom' | 'live-top' | 'live-bottom' | 'fan' | 'zigzag';
}

export interface SwoopBuyTrigger {
  armed: boolean;
  triggered: boolean;
  time: number;
  price: number;
  reason: string;
  tells: string[];
  /** Stop for the spot long (last LH or climax-bar low). */
  stop?: number;
}

/** Spot exit on a triggered BUY — flatten the long, not a short. */
export interface SwoopSellTrigger {
  armed: boolean;
  triggered: boolean;
  time: number;
  price: number;
  reason: string;
  tells: string[];
  /** exhaustion = violent climax; quiet = failed hold of a weak high; fail = close < last LH. */
  kind: 'fail' | 'exhaustion' | 'quiet';
}

export interface SwoopPivotLabel {
  time: number;
  price: number;
  text: string;
  /** Second line (CVD / vol / RSI flags). */
  sub?: string;
  kind: 'high' | 'low' | 'buy' | 'sell';
}

export interface SwoopResult {
  state: SwoopState;
  pattern: SwoopBookPattern;
  armed: boolean;
  highs: SwoopPoint[];
  lows: SwoopPoint[];
  topSegments: SwoopSegment[];
  bottomSegments: SwoopSegment[];
  liveTopSlope: number | null;
  liveBottomSlope: number | null;
  expectedTopBand: SwoopSlopeBand | null;
  expectedBottomBand: SwoopSlopeBand | null;
  gap: number | null;
  armGap: number | null;
  compression: number | null;
  prevGapBars: number;
  projectBars: number;
  fan: SwoopFanRay[];
  drawSegments: SwoopDrawSegment[];
  labels: SwoopPivotLabel[];
  label: string;
  /** Per-gap volume / CVD / divergence read, oldest → newest. */
  gapStats: SwoopGapStat[];
  buy: SwoopBuyTrigger | null;
  sell: SwoopSellTrigger | null;
}
