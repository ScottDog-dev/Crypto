// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClerkClient, verifyToken } from '@clerk/backend';
import OpenAI from 'openai';
import { waitUntil } from '@vercel/functions';
import { normaliseMarketAnalysis, nearMissReason, toNearMissSetup } from '../_lib/deepDiveAnalysis.js';
import { startOrJoinDeepDiveJob, markJobError, serveRecentDoneJob, completeDeepDiveJob, DEEP_DIVE_FAILED_MESSAGE } from '../_lib/deepDiveJobs.js';
import {
  DEEP_DIVE_DEADLINE_MS,
  fallbackCallTimeoutMs,
  primaryCallTimeoutMs,
} from '../_lib/deepDiveJobBudget.js';
import { annotateSetupStatus, DEEP_DIVE_SETUP_STATUS_RULES } from '../_lib/deepDiveSetupStatus.js';
import { buildPrimaryResponsesRequest, deepDiveCostUsd, DESK_GROK_MODEL, DESK_GROK_REASONING_EFFORT, resolveDeepDiveModelConfig, responsesToCompletion } from '../_lib/deepDiveModel.js';
import { averageTrueRange, finalizeDeskTrades } from '../_lib/deskStructureSetups.js';
import { withScenarioFraming } from '../_lib/scenarioFraming.js';
import { logAiOutputBounded } from '../_lib/aiOutputLog.js';

const ADMIN_EMAIL = 'beartec@beartec.uk';
const AI_MIN_RISK_REWARD_RATIO = 1.5;
const XAI_PRIMARY_MODEL = process.env.XAI_PRIMARY_MODEL || 'grok-4.6';
const XAI_FALLBACK_MODEL = process.env.XAI_FALLBACK_MODEL || 'grok-4-1-fast-reasoning';
const DEEP_DIVE_MODEL = resolveDeepDiveModelConfig();

/** Discord desk: Grok call failed. Callers post a short note and no trade ideas. */
export class DeskAnalysisUnavailableError extends Error {
  detail: string;
  constructor(detail: string) {
    super("Today's analysis is unavailable");
    this.name = 'DeskAnalysisUnavailableError';
    this.detail = detail;
  }
}

function extractTextContent(message: any): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    // Prefer final text answers; collect all text-like blocks as fallback
    const parts: string[] = [];
    for (const b of message.content) {
      if (!b) continue;
      if (typeof b === 'string') parts.push(b);
      if (typeof b.text === 'string') parts.push(b.text);
      if (typeof b.thinking === 'string') parts.push(b.thinking);
      if (typeof b.content === 'string') parts.push(b.content);
    }
    const textBlock = message.content.find((b: any) => b?.type === 'text' && b?.text);
    if (textBlock?.text) return textBlock.text;
    return parts.join('\n');
  }
  if (typeof message.reasoning_content === 'string') return message.reasoning_content;
  return '';
}

/** Prefer a JSON object that actually contains desk fields (not the whole API message). */
function parseDeskJsonPayload(
  raw: string,
): { multiTFInsights?: any; bestTrades?: any[]; openTradeReviews?: any[] } | null {
  if (!raw) return null;
  const cleaned = raw.replace(/```json\n?/gi, '').replace(/```\n?/g, '').trim();
  // Try full match first
  const attempts: string[] = [];
  const full = cleaned.match(/\{[\s\S]*\}/);
  if (full) attempts.push(full[0]);
  // Prefer objects that mention desk fields
  const marker = cleaned.search(
    /"bestTrades"\s*:|"multiTFInsights"\s*:|"openTradeReviews"\s*:/,
  );
  if (marker >= 0) {
    let start = cleaned.lastIndexOf('{', marker);
    if (start >= 0) {
      let depth = 0;
      for (let i = start; i < cleaned.length; i++) {
        if (cleaned[i] === '{') depth++;
        else if (cleaned[i] === '}') {
          depth--;
          if (depth === 0) {
            attempts.unshift(cleaned.slice(start, i + 1));
            break;
          }
        }
      }
    }
  }
  for (const chunk of attempts) {
    try {
      const parsed = JSON.parse(chunk);
      if (
        parsed &&
        (parsed.bestTrades || parsed.multiTFInsights || parsed.openTradeReviews)
      ) {
        return parsed;
      }
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // try next
    }
  }
  return null;
}

/** Compact open-book snapshot for the desk model. */
export function formatOpenTradesForDeskPrompt(openTrades: any[]): string {
  if (!openTrades?.length) {
    return 'No open/pending tracked setups currently on the book.';
  }
  return openTrades
    .map((t, i) => {
      const targets = Array.isArray(t.targets) ? t.targets.join(', ') : String(t.targets || '');
      const conf =
        t.entry_confirm_level ?? t.entryConfirmLevel ?? t.entry;
      const liftTrig = t.stop_lift_trigger ?? t.stopLiftTrigger;
      const liftTo = t.stop_lift_to ?? t.stopLiftTo;
      const reasoning = String(t.reasoning || '').slice(0, 220);
      return (
        `${i + 1}. id=${t.id} ${t.direction} ${t.symbol} status=${t.status} grade=${t.grade || '?'}\n` +
        `   entry=${t.entry} SL=${t.original_stop ?? t.current_stop} TPs=[${targets}]\n` +
        `   entryConfirm=${t.entry_confirm_type || 'reclaim'}@${conf}` +
        (liftTrig != null ? ` stopLift: tag ${liftTrig}→${liftTo}` : '') +
        `\n   thesis: ${reasoning || '(none)'}`
      );
    })
    .join('\n');
}

async function verifyAuth(req: VercelRequest): Promise<{ userId: string; email: string } | null> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return null;

    const token = authHeader.substring(7);
    const secretKey = process.env.CLERK_SECRET_KEY;
    if (!secretKey) return null;
    
    const payload = await verifyToken(token, { secretKey });
    if (!payload?.sub) return null;

    const clerk = createClerkClient({ secretKey });
    const user = await clerk.users.getUser(payload.sub);
    const email = user.emailAddresses[0]?.emailAddress || '';

    return { userId: payload.sub, email };
  } catch (error) {
    console.error('Auth verification failed:', error);
    return null;
  }
}

async function getDb() {
  const pg = await import('pg');
  const Pool = pg.default?.Pool || pg.Pool;
  const pool = new (Pool as any)({ 
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000
  });
  return pool;
}

// Structural quality gate constants
const FIB_OTE_RETRACEMENT_HIGH = 0.382;  // Upper bound of the ICT OTE zone
const FIB_OTE_RETRACEMENT_LOW  = 0.705;  // Lower bound of the ICT OTE zone
const FVG_STRUCT_SIZE_MULTIPLIER  = 2;   // FVG size × this = structural tolerance radius
const FVG_STRUCT_PRICE_TOLERANCE  = 0.005; // 0.5% price tolerance for structural proximity

function calculateRSI(bars: any[], period = 14): number {
  if (bars.length < period + 1) return 50;
  const closes = bars.map(b => b.close);
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function calculateMACD(bars: any[]): { histogram: number; crossover: string } {
  if (bars.length < 26) return { histogram: 0, crossover: 'none' };
  const closes = bars.map(b => b.close);
  const ema12 = calculateEMA(closes, 12);
  const ema26 = calculateEMA(closes, 26);
  const macdLine = ema12 - ema26;
  const signalLine = calculateEMA([...Array(8).fill(macdLine), macdLine], 9);
  const histogram = macdLine - signalLine;
  const prevHistogram = histogram * 0.9;
  let crossover = 'none';
  if (histogram > 0 && prevHistogram < 0) crossover = 'bullish';
  else if (histogram < 0 && prevHistogram > 0) crossover = 'bearish';
  return { histogram, crossover };
}

function calculateEMA(data: number[], period: number): number {
  if (data.length < period) return data[data.length - 1] || 0;
  const multiplier = 2 / (period + 1);
  let ema = data.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < data.length; i++) {
    ema = (data[i] - ema) * multiplier + ema;
  }
  return ema;
}

function calculateStochastic(bars: any[], kPeriod = 14, dPeriod = 3): { k: number; d: number; crossover: string } {
  if (bars.length < kPeriod) return { k: 50, d: 50, crossover: 'none' };
  const recent = bars.slice(-kPeriod);
  const currentClose = bars[bars.length - 1].close;
  const lowestLow = Math.min(...recent.map(b => b.low));
  const highestHigh = Math.max(...recent.map(b => b.high));
  const k = highestHigh === lowestLow ? 50 : ((currentClose - lowestLow) / (highestHigh - lowestLow)) * 100;
  const d = k * 0.9;
  let crossover = 'none';
  if (k > d && k < 25) crossover = 'bullish';
  else if (k < d && k > 75) crossover = 'bearish';
  return { k, d, crossover };
}

function calculateATR(bars: any[], period = 14): number {
  if (bars.length < period + 1) return 0;
  let atrSum = 0;
  for (let i = bars.length - period; i < bars.length; i++) {
    const high = bars[i].high;
    const low = bars[i].low;
    const prevClose = bars[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    atrSum += tr;
  }
  return atrSum / period;
}

function calculateADX(bars: any[], period = 14): number {
  if (bars.length < period * 2) return 25;
  let plusDM = 0, minusDM = 0, tr = 0;
  for (let i = bars.length - period; i < bars.length; i++) {
    const upMove = bars[i].high - bars[i - 1].high;
    const downMove = bars[i - 1].low - bars[i].low;
    plusDM += upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM += downMove > upMove && downMove > 0 ? downMove : 0;
    tr += Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
  }
  if (tr === 0) return 25;
  const plusDI = (plusDM / tr) * 100;
  const minusDI = (minusDM / tr) * 100;
  const dx = Math.abs(plusDI - minusDI) / (plusDI + minusDI) * 100;
  return dx || 25;
}

function calculateBollingerBands(bars: any[], period = 20, stdDev = 2): { middle: number; squeeze: boolean; bandwidth: number } {
  if (bars.length < period) return { middle: bars[bars.length - 1]?.close || 0, squeeze: false, bandwidth: 0 };
  const closes = bars.slice(-period).map(b => b.close);
  const sma = closes.reduce((a, b) => a + b, 0) / period;
  const variance = closes.reduce((sum, c) => sum + Math.pow(c - sma, 2), 0) / period;
  const std = Math.sqrt(variance);
  const upper = sma + stdDev * std;
  const lower = sma - stdDev * std;
  const bandwidth = (upper - lower) / sma;
  return { middle: sma, squeeze: bandwidth < 0.02, bandwidth };
}

function calculateVWAP(bars: any[]): { vwap: number } {
  let cumVolume = 0, cumTPV = 0;
  for (const bar of bars.slice(-50)) {
    const tp = (bar.high + bar.low + bar.close) / 3;
    cumTPV += tp * bar.volume;
    cumVolume += bar.volume;
  }
  return { vwap: cumVolume > 0 ? cumTPV / cumVolume : bars[bars.length - 1]?.close || 0 };
}

function calculateOBV(bars: any[]): { obv: number } {
  let obv = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].close > bars[i - 1].close) obv += bars[i].volume;
    else if (bars[i].close < bars[i - 1].close) obv -= bars[i].volume;
  }
  return { obv };
}

function detectBOSCHoCH(bars: any[]): { bos: number; choch: number } {
  let bos = 0, choch = 0;
  const recent = bars.slice(-50);
  for (let i = 5; i < recent.length; i++) {
    const prevHigh = Math.max(...recent.slice(i - 5, i).map(b => b.high));
    const prevLow = Math.min(...recent.slice(i - 5, i).map(b => b.low));
    if (recent[i].close > prevHigh) bos++;
    if (recent[i].close < prevLow) choch++;
  }
  return { bos, choch };
}

function computeFibLevels(bars: any[]): { oteHigh: number; oteLow: number; swingLow: number; swingHigh: number } | null {
  const recent = bars.slice(-100);
  if (recent.length < 15) return null;
  let swingHigh = -Infinity, swingLow = Infinity;
  const lookback = 5;
  for (let i = lookback; i < recent.length - lookback; i++) {
    const isHigh = recent.slice(i - lookback, i).every((b: any) => b.high <= recent[i].high) &&
                   recent.slice(i + 1, i + lookback + 1).every((b: any) => b.high <= recent[i].high);
    const isLow  = recent.slice(i - lookback, i).every((b: any) => b.low >= recent[i].low) &&
                   recent.slice(i + 1, i + lookback + 1).every((b: any) => b.low >= recent[i].low);
    if (isHigh && recent[i].high > swingHigh) swingHigh = recent[i].high;
    if (isLow  && recent[i].low  < swingLow)  swingLow  = recent[i].low;
  }
  if (swingHigh === -Infinity || swingLow === Infinity || swingHigh <= swingLow) return null;
  const range = swingHigh - swingLow;
  // OTE zone: 0.382-0.705 retracement from the swing high (price pulling back into range)
  return {
    swingLow,
    swingHigh,
    oteHigh: swingHigh - range * FIB_OTE_RETRACEMENT_HIGH,
    oteLow:  swingHigh - range * FIB_OTE_RETRACEMENT_LOW,
  };
}

function detectFVGs(
  bars: any[],
): { bullish: Array<{low: number; high: number}>; bearish: Array<{low: number; high: number}> } {
  const bullish: Array<{low: number; high: number}> = [];
  const bearish: Array<{low: number; high: number}> = [];
  const recent = bars.slice(-100);

  // Collect all raw FVGs with no ATR filter
  const rawBullish: Array<{low: number; high: number}> = [];
  const rawBearish: Array<{low: number; high: number}> = [];
  for (let i = 2; i < recent.length; i++) {
    if (recent[i].low > recent[i - 2].high) {
      rawBullish.push({ low: recent[i - 2].high, high: recent[i].low });
    }
    if (recent[i].high < recent[i - 2].low) {
      rawBearish.push({ low: recent[i].high, high: recent[i - 2].low });
    }
  }

  // Structural quality gate: keep only FVGs aligned with a real level
  const swings = detectSwingPivots(recent, 5);
  const obs = detectOrderBlocks(recent);
  const fib = computeFibLevels(recent);
  const ema20  = calculateEMA(recent.map(b => b.close), 20);
  const ema50  = calculateEMA(recent.map(b => b.close), 50);
  const ema200 = calculateEMA(recent.map(b => b.close), 200);

  const isAtStructure = (fvgLow: number, fvgHigh: number): boolean => {
    const fvgMid = (fvgLow + fvgHigh) / 2;
    const tolerance = Math.max((fvgHigh - fvgLow) * FVG_STRUCT_SIZE_MULTIPLIER, fvgMid * FVG_STRUCT_PRICE_TOLERANCE);
    if ([...swings.highs, ...swings.lows].some(s => Math.abs(s - fvgMid) <= tolerance)) return true;
    if ([...obs.bullish, ...obs.bearish].some(ob => ob.low <= fvgHigh && ob.high >= fvgLow)) return true;
    if (fib && fvgHigh >= fib.oteLow && fvgLow <= fib.oteHigh) return true;
    if ([ema20, ema50, ema200].some(e => e > 0 && Math.abs(e - fvgMid) <= tolerance)) return true;
    return false;
  };

  for (const fvg of rawBullish.slice(-10)) {
    if (isAtStructure(fvg.low, fvg.high)) bullish.push(fvg);
  }
  for (const fvg of rawBearish.slice(-10)) {
    if (isAtStructure(fvg.low, fvg.high)) bearish.push(fvg);
  }
  return { bullish: bullish.slice(-3), bearish: bearish.slice(-3) };
}

function detectOrderBlocks(bars: any[]): { bullish: Array<{low: number; high: number}>; bearish: Array<{low: number; high: number}> } {
  const bullish: Array<{low: number; high: number}> = [];
  const bearish: Array<{low: number; high: number}> = [];
  const recent = bars.slice(-100);
  for (let i = 1; i < recent.length - 3; i++) {
    const isBullishImpulse = recent[i + 1].close > recent[i].high && recent[i + 2].close > recent[i].high;
    const isBearishImpulse = recent[i + 1].close < recent[i].low && recent[i + 2].close < recent[i].low;
    // Bearish OB: last bullish candle before a bearish impulse
    if (recent[i].close > recent[i].open && isBearishImpulse) {
      bearish.push({ low: recent[i].low, high: recent[i].high });
    }
    // Bullish OB: last bearish candle before a bullish impulse
    if (recent[i].close < recent[i].open && isBullishImpulse) {
      bullish.push({ low: recent[i].low, high: recent[i].high });
    }
  }
  return { bullish: bullish.slice(-3), bearish: bearish.slice(-3) };
}

function calculateVolumeProfile(bars: any[]): { poc: number; vah: number; val: number } {
  const recent = bars.slice(-200);
  if (recent.length === 0) return { poc: 0, vah: 0, val: 0 };
  const low = Math.min(...recent.map(b => b.low));
  const high = Math.max(...recent.map(b => b.high));
  const range = high - low;
  if (range === 0) return { poc: recent[recent.length - 1].close, vah: high, val: low };
  const buckets = 50;
  const bucketSize = range / buckets;
  const volumeBuckets = new Array(buckets).fill(0);
  for (const bar of recent) {
    const startBucket = Math.floor((bar.low - low) / bucketSize);
    const endBucket = Math.min(Math.floor((bar.high - low) / bucketSize), buckets - 1);
    const barsInBucket = endBucket - startBucket + 1;
    for (let b = Math.max(0, startBucket); b <= endBucket; b++) {
      volumeBuckets[b] += bar.volume / Math.max(1, barsInBucket);
    }
  }
  const pocBucket = volumeBuckets.indexOf(Math.max(...volumeBuckets));
  const poc = low + (pocBucket + 0.5) * bucketSize;
  const totalVolume = volumeBuckets.reduce((a, b) => a + b, 0);
  const targetVolume = totalVolume * 0.7;
  let accumulated = 0;
  let vahBucket = pocBucket;
  let valBucket = pocBucket;
  let upper = pocBucket;
  let lower = pocBucket;
  while (accumulated < targetVolume && (upper < buckets - 1 || lower > 0)) {
    const upVol = upper < buckets - 1 ? volumeBuckets[upper + 1] : 0;
    const downVol = lower > 0 ? volumeBuckets[lower - 1] : 0;
    if (upVol >= downVol && upper < buckets - 1) { upper++; accumulated += upVol; vahBucket = upper; }
    else if (lower > 0) { lower--; accumulated += downVol; valBucket = lower; }
    else break;
  }
  return {
    poc,
    vah: low + (vahBucket + 1) * bucketSize,
    val: low + valBucket * bucketSize
  };
}

function detectSwingPivots(bars: any[], lookback = 5): { highs: number[]; lows: number[] } {
  const recent = bars.slice(-100);
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = lookback; i < recent.length - lookback; i++) {
    const window = recent.slice(i - lookback, i + lookback + 1);
    if (recent[i].high === Math.max(...window.map(b => b.high))) highs.push(recent[i].high);
    if (recent[i].low === Math.min(...window.map(b => b.low))) lows.push(recent[i].low);
  }
  return { highs: highs.slice(-5), lows: lows.slice(-5) };
}

async function fetchBarsForTF(symbol: string, tf: string, limit = 500) {
  const capped = Math.max(50, Math.min(1000, limit));
  // Prefer global / data-api endpoints (Vercel often blocked on binance.us alone)
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${capped}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${capped}`,
    `https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${capped}`,
  ];
  let lastError: Error | null = null;
  for (const url of urls) {
    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        lastError = new Error(`Failed to fetch ${tf} data (${response.status}) from ${url}`);
        continue;
      }
      const data = await response.json();
      if (!Array.isArray(data) || data.length === 0) {
        lastError = new Error(`Empty klines for ${tf} from ${url}`);
        continue;
      }
      return data.map((k: any) => ({
        time: k[0] / 1000,
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5]),
      }));
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError || new Error(`Failed to fetch ${tf} data`);
}

/** One kline fetch per timeframe. Optional frames fail soft so the desk still posts. */
export async function fetchDeskTimeframes(
  symbol: string,
  required: string[],
  optional: string[] = [],
): Promise<Record<string, Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>>> {
  const out: Record<string, any[]> = {};
  const needed = Array.from(new Set([...required, ...optional]));
  await Promise.all(needed.map(async (tf) => {
    try {
      out[tf] = await fetchBarsForTF(symbol, tf);
    } catch (err: any) {
      if (required.includes(tf)) throw err;
      console.warn(`[desk] optional ${tf} bars unavailable for ${symbol}:`, err?.message || err);
      out[tf] = [];
    }
  }));
  return out;
}

function formatMacroPrice(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toFixed(5);
}

function formatMacroDate(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

function detectDatedSwings(
  bars: any[],
  lookback: number,
  maxEach = 10,
): { highs: Array<{ price: number; date: string; time: number }>; lows: Array<{ price: number; date: string; time: number }> } {
  const highs: Array<{ price: number; date: string; time: number }> = [];
  const lows: Array<{ price: number; date: string; time: number }> = [];
  if (bars.length < lookback * 2 + 1) return { highs, lows };
  for (let i = lookback; i < bars.length - lookback; i++) {
    const window = bars.slice(i - lookback, i + lookback + 1);
    if (bars[i].high === Math.max(...window.map((b) => b.high))) {
      highs.push({ price: bars[i].high, date: formatMacroDate(bars[i].time), time: bars[i].time });
    }
    if (bars[i].low === Math.min(...window.map((b) => b.low))) {
      lows.push({ price: bars[i].low, date: formatMacroDate(bars[i].time), time: bars[i].time });
    }
  }
  return { highs: highs.slice(-maxEach), lows: lows.slice(-maxEach) };
}

function rangeOf(bars: any[], count: number): { high: number; low: number } | null {
  const slice = bars.slice(-count);
  if (!slice.length) return null;
  return {
    high: Math.max(...slice.map((b) => b.high)),
    low: Math.min(...slice.map((b) => b.low)),
  };
}

type MacroProximity = 'near' | 'approaching' | 'far';

function classifyMacroDistance(
  price: number,
  level: number,
  nearPct = 8,
  approachPct = 16,
): { pct: number; band: MacroProximity } {
  const pct = Math.abs(level - price) / price * 100;
  if (pct <= nearPct) return { pct, band: 'near' };
  if (pct <= approachPct) return { pct, band: 'approaching' };
  return { pct, band: 'far' };
}

/**
 * Weekly + monthly areas of interest. Only nearby / approaching levels are
 * candidates for analysis or TP2. Far-away history is listed as IGNORE.
 */
async function buildMacroContext(
  symbol: string,
  prefetched?: { weekly: any[]; monthly: any[]; price?: number },
): Promise<{ text: string; levels: string[] }> {
  const weekly = prefetched
    ? prefetched.weekly
    : await fetchBarsForTF(symbol, '1w', 400).catch((err) => {
      console.warn(`[macro] weekly fetch failed for ${symbol}:`, err?.message || err);
      return [] as any[];
    });
  const monthly = prefetched
    ? prefetched.monthly
    : await fetchBarsForTF(symbol, '1M', 160).catch((err) => {
      console.warn(`[macro] monthly fetch failed for ${symbol}:`, err?.message || err);
      return [] as any[];
    });

  const price = (prefetched?.price && prefetched.price > 0)
    ? prefetched.price
    : (weekly.at(-1)?.close ?? monthly.at(-1)?.close);
  if (!price) {
    return { text: 'MACRO CONTEXT: unavailable (no weekly/monthly bars).', levels: [] };
  }

  const weeklyAtr = weekly.length ? calculateATR(weekly, 14) : 0;
  const nearPct = weeklyAtr > 0 ? Math.min(12, Math.max(6, (weeklyAtr / price) * 100 * 2)) : 8;
  const approachPct = nearPct * 2;

  const lines: string[] = [
    `**MACRO CONTEXT (weekly / monthly)**`,
    `Spot: $${formatMacroPrice(price)} · nearby ≈ within ${nearPct.toFixed(1)}% or ~2.5 weekly ATRs`,
    `Relevance: IGNORE far levels. Only NEAR / APPROACHING levels may be mentioned or used as TP2, and only if price can get there without first reversing the other way.`,
  ];
  const relevant: string[] = [];

  const addCandidate = (label: string, levelPrice: number, extra = '') => {
    const { pct, band } = classifyMacroDistance(price, levelPrice, nearPct, approachPct);
    const dir = levelPrice >= price ? 'above' : 'below';
    const tag = band === 'far' ? 'IGNORE (too far)' : band === 'near' ? 'NEAR' : 'APPROACHING';
    const line = `${tag} ${label} $${formatMacroPrice(levelPrice)} (${pct.toFixed(1)}% ${dir})${extra ? ` — ${extra}` : ''}`;
    lines.push(`- ${line}`);
    if (band !== 'far') relevant.push(line);
  };

  const describeTf = (tf: string, bars: any[], lookback: number, rangeBars: number) => {
    if (!bars.length) {
      lines.push(`- ${tf}: no data`);
      return;
    }
    const swings = detectDatedSwings(bars, lookback, 10);
    const range = rangeOf(bars, rangeBars);
    const ema20 = calculateEMA(bars.map((b) => b.close), 20);

    if (range) {
      addCandidate(`${tf} range high`, range.high);
      addCandidate(`${tf} range low`, range.low);
    }
    lines.push(`- ${tf} EMA20 $${formatMacroPrice(ema20)}`);

    for (const h of swings.highs) {
      const idx = bars.findIndex((b) => b.time === h.time);
      const laterBroke = idx >= 0 && bars.slice(idx + 1).some((b) => b.close > h.price * 1.002);
      const extra = laterBroke ? `old breakout/retest ${h.date}` : `swing high ${h.date}`;
      addCandidate(`${tf} ${extra}`, h.price);
    }
    for (const l of swings.lows) {
      const idx = bars.findIndex((b) => b.time === l.time);
      const laterBroke = idx >= 0 && bars.slice(idx + 1).some((b) => b.close < l.price * 0.998);
      const extra = laterBroke ? `old breakdown/retest ${l.date}` : `swing low ${l.date}`;
      addCandidate(`${tf} ${extra}`, l.price);
    }
  };

  describeTf('1w', weekly, 3, 52);
  describeTf('1M', monthly, 2, 24);

  if (!relevant.length) {
    lines.push('- No weekly/monthly level is close enough to matter on this trade. Keep TP2 on current-range structure.');
  }

  return { text: lines.join('\n'), levels: relevant.slice(0, 10) };
}

function buildTargetsRule(higherTimeframe: string, lowerTimeframe: string): string {
  return (
    `9. REFERENCE LEVELS (targets field, TP1/TP2 are internal labels):\n` +
    `   - Targets are real opposing swings or range edges on ${higherTimeframe}/${lowerTimeframe}, never a fixed percent of price.\n` +
    `   - Start at the nearest opposing level. If the distance ratio to that level is under the minimum, step out to the next real opposing level and measure the ratio there.\n` +
    `   - The second reference level is the next structural level beyond the one you used. A weekly/monthly magnet may be used ONLY if it is NEAR or APPROACHING ` +
    `AND price could plausibly reach it without first reversing the other way past invalidation. If it is far, IGNORE it.\n` +
    `   - If every real target is still under the minimum ratio, still return that best candidate with "tradeable": false and the measured riskRewardRatio. Do not return an empty bestTrades array only because the nearest level is too close.`
  );
}


function describeOpenZones(bars: any[]) {
  const recent = bars.slice(-100);
  const swings = detectSwingPivots(recent, 5);
  const zones: Array<{ low: number; high: number; index: number; side: 'bull' | 'bear' }> = [];
  const bullFvg: typeof zones = [];
  const bearFvg: typeof zones = [];
  const bullOb: typeof zones = [];
  const bearOb: typeof zones = [];
  for (let i = 2; i < recent.length; i++) {
    if (recent[i].low > recent[i - 2].high) {
      bullFvg.push({ low: recent[i - 2].high, high: recent[i].low, index: i, side: 'bull' });
    }
    if (recent[i].high < recent[i - 2].low) {
      bearFvg.push({ low: recent[i].high, high: recent[i - 2].low, index: i, side: 'bear' });
    }
  }
  for (let i = 1; i < recent.length - 3; i++) {
    const bullImpulse = recent[i + 1].close > recent[i].high && recent[i + 2].close > recent[i].high;
    const bearImpulse = recent[i + 1].close < recent[i].low && recent[i + 2].close < recent[i].low;
    if (recent[i].close > recent[i].open && bearImpulse) {
      bearOb.push({ low: recent[i].low, high: recent[i].high, index: i, side: 'bear' });
    }
    if (recent[i].close < recent[i].open && bullImpulse) {
      bullOb.push({ low: recent[i].low, high: recent[i].high, index: i, side: 'bull' });
    }
  }
  const stillOpen = (zone: (typeof zones)[number]) => {
    for (let j = zone.index + 1; j < recent.length; j++) {
      if (zone.side === 'bull' && recent[j].close < zone.low) return false;
      if (zone.side === 'bear' && recent[j].close > zone.high) return false;
    }
    return true;
  };
  const originOf = (zone: (typeof zones)[number]) => {
    if (zone.side === 'bull') {
      const lows = swings.lows.filter((v) => v <= zone.low * 1.001);
      if (!lows.length) return recent[Math.max(0, zone.index - 2)].low;
      return lows.reduce((best, v) => (Math.abs(v - zone.low) < Math.abs(best - zone.low) ? v : best));
    }
    const highs = swings.highs.filter((v) => v >= zone.high * 0.999);
    if (!highs.length) return recent[Math.max(0, zone.index - 2)].high;
    return highs.reduce((best, v) => (Math.abs(v - zone.high) < Math.abs(best - zone.high) ? v : best));
  };
  const fmt = (list: typeof zones) => {
    const kept = list.filter(stillOpen).slice(-3);
    if (!kept.length) return 'None';
    return kept
      .map((zone) => `$${zone.low.toFixed(4)}-$${zone.high.toFixed(4)} origin $${originOf(zone).toFixed(4)}`)
      .join(' | ');
  };
  return {
    bullFVGs: fmt(bullFvg),
    bearFVGs: fmt(bearFvg),
    bullOBs: fmt(bullOb),
    bearOBs: fmt(bearOb),
  };
}

function computeIndicators(bars: any[]) {
  const currentPrice = bars[bars.length - 1].close;
  const rsi = calculateRSI(bars, 14);
  const macd = calculateMACD(bars);
  const stoch = calculateStochastic(bars, 14, 3);
  const atr = calculateATR(bars, 14);
  const adx = calculateADX(bars);
  const bb = calculateBollingerBands(bars, 20, 2);
  const vwapCalc = calculateVWAP(bars);
  const obv = calculateOBV(bars);
  const boschoch = detectBOSCHoCH(bars);
  const openZones = describeOpenZones(bars);
  const volProfile = calculateVolumeProfile(bars);
  const swings = detectSwingPivots(bars);
  const recentHigh = Math.max(...bars.slice(-20).map(b => b.high));
  const recentLow = Math.min(...bars.slice(-20).map(b => b.low));

  // Fibonacci OTE zone
  const fib = computeFibLevels(bars);
  const fibOteZone = fib
    ? `$${fib.oteLow.toFixed(4)}-$${fib.oteHigh.toFixed(4)} (swing $${fib.swingLow.toFixed(4)}-$${fib.swingHigh.toFixed(4)})`
    : 'n/a';

  // Key EMA values
  const ema20  = calculateEMA(bars.map(b => b.close), 20);
  const ema50  = calculateEMA(bars.map(b => b.close), 50);
  const ema200 = calculateEMA(bars.map(b => b.close), 200);

  // EMA confluence flags
  const emaTol = currentPrice * FVG_STRUCT_PRICE_TOLERANCE;
  const emaConf: string[] = [];
  if (Math.abs(ema20  - currentPrice) <= emaTol) emaConf.push(`EMA20@$${ema20.toFixed(4)}`);
  if (Math.abs(ema50  - currentPrice) <= emaTol) emaConf.push(`EMA50@$${ema50.toFixed(4)}`);
  if (Math.abs(ema200 - currentPrice) <= emaTol) emaConf.push(`EMA200@$${ema200.toFixed(4)}`);

  // Whether current price is inside the Fib OTE zone
  const inFibOte = fib ? (currentPrice <= fib.oteHigh && currentPrice >= fib.oteLow) : false;

  return {
    currentPrice,
    rsi: rsi.toFixed(2),
    macd: { histogram: macd.histogram.toFixed(4), crossover: macd.crossover },
    stoch: { k: stoch.k.toFixed(2), d: stoch.d.toFixed(2), crossover: stoch.crossover },
    atr: atr.toFixed(6),
    adx: adx.toFixed(2),
    bb: { middle: bb.middle.toFixed(4), squeeze: bb.squeeze, bandwidth: (bb.bandwidth * 100).toFixed(2) },
    vwap: vwapCalc.vwap.toFixed(4),
    obv: (obv.obv / 1000000).toFixed(2) + 'M',
    bos: boschoch.bos,
    choch: boschoch.choch,
    poc: volProfile.poc.toFixed(4),
    vah: volProfile.vah.toFixed(4),
    val: volProfile.val.toFixed(4),
    bullFVGs: openZones.bullFVGs,
    bearFVGs: openZones.bearFVGs,
    bullOBs: openZones.bullOBs,
    bearOBs: openZones.bearOBs,
    swingHighs: swings.highs.map(h => `$${h.toFixed(4)}`).join(' → ') || 'None',
    swingLows: swings.lows.map(l => `$${l.toFixed(4)}`).join(' → ') || 'None',
    recentHigh: recentHigh.toFixed(4),
    recentLow: recentLow.toFixed(4),
    fibOteZone,
    inFibOte,
    ema20: ema20.toFixed(4),
    ema50: ema50.toFixed(4),
    ema200: ema200.toFixed(4),
    emaConf: emaConf.length > 0 ? emaConf.join(', ') : 'None',
  };
}

function buildGeneralPrompt(symbol: string, higherTimeframe: string, lowerTimeframe: string, higherData: ReturnType<typeof computeIndicators>, lowerData: ReturnType<typeof computeIndicators>) {
  const fmtTF = (label: string, d: ReturnType<typeof computeIndicators>) => `
**${label} (${label === higherTimeframe ? 'Higher TF bias' : 'Lower TF execution'}):**
- Price: $${d.currentPrice}, ATR(14): $${d.atr}, RSI: ${d.rsi}, MACD hist: ${d.macd.histogram}${d.macd.crossover !== 'none' ? ` (${d.macd.crossover})` : ''}
- Stoch: %K ${d.stoch.k}, %D ${d.stoch.d}${d.stoch.crossover !== 'none' ? ` (${d.stoch.crossover})` : ''} | ADX: ${d.adx}
- Volume Profile: POC $${d.poc} | VAH $${d.vah} | VAL $${d.val}
- VWAP: $${d.vwap} | OBV: ${d.obv} | BOS: ${d.bos} | CHoCH: ${d.choch}
- Bullish FVGs: ${d.bullFVGs} | Bearish FVGs: ${d.bearFVGs}
- Bullish OBs: ${d.bullOBs} | Bearish OBs: ${d.bearOBs}
- Swing Highs: ${d.swingHighs} | Swing Lows: ${d.swingLows}
- EMAs: 20=$${d.ema20} 50=$${d.ema50} 200=$${d.ema200} | EMA confluence: ${d.emaConf}
- Fib OTE zone (0.382-0.705): ${d.fibOteZone}${d.inFibOte ? ' ← price IN OTE' : ''}
- Range: $${d.recentLow} - $${d.recentHigh}`;

  return `Symbol: ${symbol} | General multi-timeframe overview
Higher timeframe: ${higherTimeframe}
Lower timeframe: ${lowerTimeframe}
${fmtTF(higherTimeframe, higherData)}
${fmtTF(lowerTimeframe, lowerData)}

Give a concise at-a-glance analysis only. Do NOT produce a trade plan, trigger/invalidation levels, targets, or risk/reward.
- Higher timeframe: focus on dominant bias/trend and key levels.
- Lower timeframe: focus on momentum/structure, alignment with the higher timeframe, and nearby trigger levels.
- Keep summaries brief and actionable.

Respond with ONLY valid JSON:
{
  "multiTFInsights": {
    "${higherTimeframe}": { "summary": "1-2 sentences on higher timeframe bias/trend", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "${lowerTimeframe}": { "summary": "1-2 sentences on lower timeframe momentum/structure", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "overallSummary": "1-2 sentences on alignment between the two timeframes and what matters next"
  }
}`;
}

async function generateGeneralPairAnalysis(apiKey: string, symbol: string, higherTimeframe: string, lowerTimeframe: string) {
  const requestedFrames = Array.from(new Set([lowerTimeframe, higherTimeframe]));
  const barsByTimeframe = Object.fromEntries(
    await Promise.all(requestedFrames.map(async (tf) => [tf, await fetchBarsForTF(symbol, tf)]))
  ) as Record<string, any[]>;

  const lowerData = computeIndicators(barsByTimeframe[lowerTimeframe]);
  const higherData = computeIndicators(barsByTimeframe[higherTimeframe]);
  const generalPrompt = buildGeneralPrompt(symbol, higherTimeframe, lowerTimeframe, higherData, lowerData);

  const openai = new OpenAI({
    baseURL: 'https://api.x.ai/v1',
    apiKey,
    timeout: 250000,
  });

  let completion: any;
  try {
    completion = await (openai.chat.completions.create as any)({
      model: XAI_PRIMARY_MODEL,
      messages: [
        { role: 'system', content: withScenarioFraming('You are a concise crypto market analyst. Compare the higher and lower timeframe, explain bias, momentum, structure, and key levels, and keep it lightweight. Never produce a trade plan or tell the reader what to do. Always respond with valid JSON only.') },
        { role: 'user', content: generalPrompt }
      ],
      temperature: 0.2,
      max_tokens: 1200
    });
  } catch (primaryModelError: any) {
    console.warn(`⚠️ ${XAI_PRIMARY_MODEL} failed (${primaryModelError.message}), falling back to ${XAI_FALLBACK_MODEL}`);
    completion = await openai.chat.completions.create({
      model: XAI_FALLBACK_MODEL,
      messages: [
        { role: 'system', content: withScenarioFraming('You are a concise crypto market analyst. Compare the higher and lower timeframe, explain bias, momentum, structure, and key levels, and keep it lightweight. Never produce a trade plan or tell the reader what to do. Always respond with valid JSON only.') },
        { role: 'user', content: generalPrompt }
      ],
      temperature: 0.3,
      max_tokens: 1200
    });
  }

  const inputTokens = completion.usage?.prompt_tokens || 0;
  const outputTokens = completion.usage?.completion_tokens || 0;
  const estimatedCost = deepDiveCostUsd(inputTokens, outputTokens);

  let multiTFInsights: any = null;
  try {
    let rawContent = extractTextContent(completion.choices[0]?.message);
    rawContent = rawContent.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { multiTFInsights: null };
    multiTFInsights = parsed.multiTFInsights || null;
  } catch (parseError) {
    console.error('Failed to parse Grok response:', parseError);
  }

  return {
    multiTFInsights,
    estimatedCost,
    tokens: { input: inputTokens, output: outputTokens },
  };
}

function normaliseSnapshots(rawSnapshots: any): any[] {
  return Array.isArray(rawSnapshots) ? rawSnapshots.filter(Boolean) : [];
}

function rotateSnapshots(rawSnapshots: any, nextSnapshot: any) {
  return [nextSnapshot, ...normaliseSnapshots(rawSnapshots)].slice(0, 3);
}

export async function runGeneralPairRefresh(pool: any, apiKey: string, symbol: string, higherTimeframe: string, lowerTimeframe: string) {
  const {
    encodeCryptoAiPairInterval,
    getCryptoAiCycleSession,
    getSessionDisplayName,
  } = await import('../_lib/cryptoAiConfig.js');
  const interval = encodeCryptoAiPairInterval(higherTimeframe as any, lowerTimeframe as any);
  const generated = await generateGeneralPairAnalysis(apiKey, symbol, higherTimeframe, lowerTimeframe);
  const session = getCryptoAiCycleSession();
  const generatedAt = new Date().toISOString();
  const snapshot = {
    session,
    label: getSessionDisplayName(session),
    generatedAt,
    higherTimeframe,
    lowerTimeframe,
    multiTFInsights: generated.multiTFInsights,
    estimatedCost: generated.estimatedCost,
    tokens: generated.tokens,
  };

  const existing = await pool.query(
    `SELECT id, snapshots
     FROM crypto_scan_cache
     WHERE symbol = $1 AND interval = $2 AND mode = 'general'
     LIMIT 1`,
    [symbol, interval],
  );

  const snapshots = rotateSnapshots(existing.rows[0]?.snapshots, snapshot);
  const aiNarration = {
    multiTFInsights: generated.multiTFInsights,
    estimatedCost: generated.estimatedCost,
    tokens: generated.tokens,
    refreshedAt: generatedAt,
    session,
  };

  await pool.query(
    `INSERT INTO crypto_scan_cache (
       id, symbol, interval, mode, scores, ai_narration, higher_timeframe, lower_timeframe, snapshots, created_at, updated_at
     ) VALUES (
       gen_random_uuid(), $1, $2, 'general', '{}'::jsonb, $3::jsonb, $4, $5, $6::jsonb, NOW(), NOW()
     )
     ON CONFLICT (symbol, interval, mode)
     DO UPDATE SET
       ai_narration = EXCLUDED.ai_narration,
       higher_timeframe = EXCLUDED.higher_timeframe,
       lower_timeframe = EXCLUDED.lower_timeframe,
       snapshots = EXCLUDED.snapshots,
       updated_at = NOW()`,
    [symbol, interval, JSON.stringify(aiNarration), higherTimeframe, lowerTimeframe, JSON.stringify(snapshots)],
  );

  return {
    cached: false,
    session,
    refreshedAt: generatedAt,
    snapshots,
    multiTFInsights: generated.multiTFInsights,
    estimatedCost: generated.estimatedCost,
    tokens: generated.tokens,
  };
}

/** Map common desk aliases to Binance spot symbols (cache + klines). */
export function normalizeBinanceSpotSymbol(raw: string): string {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return 'BTCUSDT';
  if (s === 'BTC' || s === 'XBT' || s === 'BTCUSD' || s === 'XBTUSD') return 'BTCUSDT';
  if (s === 'ETH' || s === 'ETHUSD') return 'ETHUSDT';
  if (s === 'SOL' || s === 'SOLUSD') return 'SOLUSDT';
  if (s.endsWith('USD') && !s.endsWith('USDT') && !s.endsWith('USDC')) {
    return `${s.slice(0, -3)}USDT`;
  }
  return s;
}

/**
 * System deep-dive (no user auth / credits) — used by Discord pre-London cron.
 */
export async function runSystemDeepDive(options: {
  apiKey: string;
  symbol: string;
  higherTimeframe?: string;
  lowerTimeframe?: string;
  mode?: string;
  tradeHorizon?: string;
  minRiskReward?: number;
  minConfluence?: number;
  /** Ignored. The desk prices Grok's scenarios instead of soft-posting rejected ones. */
  softGates?: boolean;
  /**
   * Active tracker book (pending / armed / open / partial) for re-validation.
   * AI must return openTradeReviews keep|cancel for each id.
   */
  openTrades?: any[];
  /** Candles already fetched for this run. When set, this function does not fetch them again. */
  barsByTimeframe?: Record<string, any[]>;
  /** Spot from that same snapshot. Prompt and setup math use this price. */
  lockedSpot?: number;
}): Promise<{
  multiTFInsights: any;
  bestTrades: any[];
  openTradeReviews: any[];
  estimatedCost: number;
  tokens: { input: number; output: number };
  higherTimeframe: string;
  lowerTimeframe: string;
  tradeHorizon: string;
  modeId: string;
  gatesRelaxed?: boolean;
  rawTradeCount?: number;
  macroLevels?: string[];
}> {
  const {
    DEFAULT_CRYPTO_AI_HIGHER_TIMEFRAME,
    DEFAULT_CRYPTO_AI_LOWER_TIMEFRAME,
    DEFAULT_CRYPTO_AI_TRADE_HORIZON,
    normalizeCryptoAiPair,
    buildCryptoAiHorizonPromptBlock,
    getCryptoAiTradeHorizon,
  } = await import('../_lib/cryptoAiConfig.js');
  const { getAiTraderMode } = await import('../_lib/aiTraderModes.js');

  const pair = normalizeCryptoAiPair(
    options.higherTimeframe || DEFAULT_CRYPTO_AI_HIGHER_TIMEFRAME,
    options.lowerTimeframe || DEFAULT_CRYPTO_AI_LOWER_TIMEFRAME,
  );
  const higherTimeframe = pair.higherTimeframe;
  const lowerTimeframe = pair.lowerTimeframe;
  const traderMode = getAiTraderMode(options.mode);
  const tradeHorizonMeta = getCryptoAiTradeHorizon(options.tradeHorizon || DEFAULT_CRYPTO_AI_TRADE_HORIZON);
  const tradeHorizon = tradeHorizonMeta.id;
  const horizonPrompt = buildCryptoAiHorizonPromptBlock(tradeHorizon, higherTimeframe, lowerTimeframe);
  const minRiskReward = Number(options.minRiskReward ?? AI_MIN_RISK_REWARD_RATIO);
  const minConfluence = Number(options.minConfluence ?? 3);
  const counterTrendMinConfluence = minConfluence + 1;
  const symbol = normalizeBinanceSpotSymbol(options.symbol);
  const openTrades = Array.isArray(options.openTrades) ? options.openTrades : [];
  const openBookBlock = formatOpenTradesForDeskPrompt(openTrades);

  const requestedFrames = Array.from(new Set([lowerTimeframe, higherTimeframe, '1h']));
  let barsByTimeframe: Record<string, any[]>;
  if (options.barsByTimeframe) {
    barsByTimeframe = options.barsByTimeframe;
    for (const tf of [lowerTimeframe, higherTimeframe]) {
      if (!barsByTimeframe[tf]?.length) {
        throw new Error(`Shared desk snapshot is missing ${tf} candles for ${symbol}`);
      }
    }
    if (!barsByTimeframe['1h']?.length) {
      barsByTimeframe = { ...barsByTimeframe, '1h': barsByTimeframe[lowerTimeframe] };
    }
  } else {
    barsByTimeframe = Object.fromEntries(
      await Promise.all(requestedFrames.map(async (tf) => [tf, await fetchBarsForTF(symbol, tf)])),
    ) as Record<string, any[]>;
  }

  const lowerData = computeIndicators(barsByTimeframe[lowerTimeframe]);
  const higherData = computeIndicators(barsByTimeframe[higherTimeframe]);
  const lockedSpot = Number(options.lockedSpot) > 0 ? Number(options.lockedSpot) : Number(lowerData.currentPrice);
  const macro = options.barsByTimeframe
    ? await buildMacroContext(symbol, {
      weekly: options.barsByTimeframe['1w'] ?? [],
      monthly: options.barsByTimeframe['1M'] ?? [],
      price: lockedSpot,
    })
    : await buildMacroContext(symbol);

  const fmtTF = (label: string, d: ReturnType<typeof computeIndicators>) => `
**${label} (${label === higherTimeframe ? 'Higher TF bias' : 'Lower TF execution'}):**
- Price: $${lockedSpot} (shared snapshot — quote this spot only), ATR(14): $${d.atr}, RSI: ${d.rsi}, MACD hist: ${d.macd.histogram}${d.macd.crossover !== 'none' ? ` (${d.macd.crossover})` : ''}
- Stoch: %K ${d.stoch.k}, %D ${d.stoch.d}${d.stoch.crossover !== 'none' ? ` (${d.stoch.crossover})` : ''} | ADX: ${d.adx}
- Volume Profile: POC $${d.poc} | VAH $${d.vah} | VAL $${d.val}
- VWAP: $${d.vwap} | OBV: ${d.obv} | BOS: ${d.bos} | CHoCH: ${d.choch}
- Bullish FVGs: ${d.bullFVGs} | Bearish FVGs: ${d.bearFVGs}
- Bullish OBs: ${d.bullOBs} | Bearish OBs: ${d.bearOBs}
- Swing Highs: ${d.swingHighs} | Swing Lows: ${d.swingLows}
- EMAs: 20=$${d.ema20} 50=$${d.ema50} 200=$${d.ema200} | EMA confluence: ${d.emaConf}
- Fib OTE zone (0.382-0.705): ${d.fibOteZone}${d.inFibOte ? ' ← price IN OTE' : ''}
- Range: $${d.recentLow} - $${d.recentHigh}`;

  let htfBiasScore = 0;
  const higherRsi = parseFloat(higherData.rsi);
  const lowerRsi = parseFloat(lowerData.rsi);
  if (higherRsi > 55) htfBiasScore += 2;
  else if (higherRsi < 45) htfBiasScore -= 2;
  if (lowerRsi > 55) htfBiasScore += 1;
  else if (lowerRsi < 45) htfBiasScore -= 1;
  if (parseFloat(higherData.macd.histogram) > 0) htfBiasScore += 2;
  else if (parseFloat(higherData.macd.histogram) < 0) htfBiasScore -= 2;
  if (parseFloat(lowerData.macd.histogram) > 0) htfBiasScore += 1;
  else if (parseFloat(lowerData.macd.histogram) < 0) htfBiasScore -= 1;
  const dominantBias = htfBiasScore >= 2 ? 'BULLISH' : htfBiasScore <= -2 ? 'BEARISH' : 'NEUTRAL';

  const deepPrompt = `Symbol: ${symbol} | Multi-timeframe technical scenario search (educational, not advice)
LOCKED SPOT: $${lockedSpot}. This is the only current price for this run. Do not quote any other spot.
Dominant bias from ${higherTimeframe}: ${dominantBias}
${horizonPrompt}
${fmtTF(higherTimeframe, higherData)}
${fmtTF(lowerTimeframe, lowerData)}

${macro.text}

**OPEN BOOK (from trade tracker — your previous desk ideas still live)**
${openBookBlock}

**OPEN BOOK REVIEW — MANDATORY**
For EVERY setup listed above with an id, decide keep or cancel against CURRENT structure/price.
- keep: zone still valid; do NOT invent a duplicate of the same idea.
- cancel: structure filled, broken, or no longer high-probability — remove from the book.
- Prefer cancel over keep if the thesis is stale or HTF context flipped against it.
- You MUST return one openTradeReviews entry per open-book id (empty array only if open book is empty).

**TECHNICAL SCENARIO RULES — MANDATORY** (output is general educational analysis; JSON field names are legacy labels for neutral chart levels)
1. ${higherTimeframe} sets directional context and the dominant destination; it is NOT a hard veto.
2. Favour with-trend setups and tag them as "with-trend". Counter-trend setups are allowed when local structure and confluence justify them; tag them as "counter-trend" and require a higher bar.
3. Explicitly detect reversal/structure-shift triggers: a higher-low after a downtrend can trigger a LONG, and a lower-high after an uptrend can trigger a SHORT, even against the HTF bias.
4. Map the NEXT high-probability setup(s), even if price has not reached the zone yet. Pending/conditional plans are valid and should be returned.
5. For pending setups, include triggerZone and triggerCondition that describe what price must do before the setup activates.
5b. ${DEEP_DIVE_SETUP_STATUS_RULES}
6. TRIGGER LEVEL (entry field): must be at a concrete structural/indicator level appropriate to the selected trader mode — never simply the current price. Use ${lowerTimeframe} for timing/trigger even on swing/position horizons.
7. SCENARIO CONFIRMATION (MANDATORY): a raw spike through the level does not confirm the scenario. Define how price would confirm it.
   - entryConfirmType: usually "reclaim" (preferred). Use "touch" only for rare market-order style plans.
   - entryConfirmLevel: after the entry zone is tagged, price would need to reclaim this level before the scenario counts as confirmed (bullish: back above this price; bearish: back below). Often equal to entry, or slightly past entry (e.g. close above wick high of the zone / break of the micro-swing that formed the entry).
   - entryConfirmRationale: technique-specific rule in plain language (e.g. "tag FVG then close back above zone high", "sweep liquidity then reclaim prior low").
   - A wick through the entry zone is the sweep, not a cancel. Stay pending/armed until reclaim.
   - stopLoss is the scenario invalidation level. The tracker keeps that price; it does not move it to the wick.
   - The idea is invalid only if price closes through that stop, or the target already printed before confirm.
8. INVALIDATION LEVEL (stopLoss field): place it one step beyond a real swing (the zone origin, or the next swing if that origin is closer than half the 1h ATR). LONG: below that swing. SHORT: above that swing. Never use a fixed percent of price. Never add half an ATR on top of the swing. Do not return an empty bestTrades array only because the nearest swing is inside half an ATR — use the next real swing.
${buildTargetsRule(higherTimeframe, lowerTimeframe)}
10. SCENARIO PROGRESS LEVEL (MANDATORY on every scenario, descriptive only): a structural level between confirmation and the first reference level at which the scenario would be considered progressing, and the revised invalidation level from then on. Fields: stopLiftTrigger + stopLiftTo + stopLiftRationale.
   - stopLiftTrigger: between the trigger level and the first reference level (bullish: above the trigger; bearish: below).
   - stopLiftTo: the revised invalidation level, usually the trigger level. Must be tighter than the original invalidation.
11. CONFLUENCE SCORING: Fib OTE zone overlap, EMA proximity, OB alignment, swing pivot alignment, BOS/CHoCH, liquidity sweep, and trendline alignment each count as a confluence signal. More confluences = higher grade.
12. Put a concrete scenario in bestTrades whenever a swing stop and an opposing level exist: entry, stopLoss, targets, and riskRewardRatio. Mark "tradeable": true only when the distance ratio to the target you kept is ≥ ${minRiskReward}. If it is not, still return that one best candidate with "tradeable": false and the measured ratio. With-trend notes need at least ${minConfluence} confirming signal${minConfluence === 1 ? '' : 's'}; counter-trend notes need at least ${counterTrendMinConfluence}. A short confluence list does not mean an empty bestTrades array.
13. Return the standalone scenario(s) you actually find. Do NOT force sequenced or linked scenarios. You MAY mention a natural flow into another zone in overallSummary, but never withhold a good standalone scenario for lack of a second leg.
14. Return an empty bestTrades array only when there is no swing to invalidate against and no opposing level to measure. You MUST still deliver a full analysis in marketAnalysis (never leave it empty): structure, liquidity, momentum, at least one bullish and one bearish scenario with trigger/target/invalidation prices, and exactly what price must do to create a valid setup.
15. Expected hold should match the horizon (${tradeHorizonMeta.expectedHold}).
16. Do not re-issue a scenario that duplicates an open-book setup you marked keep (same direction + similar entry).
17. MACRO RELEVANCE: only discuss NEAR/APPROACHING weekly-monthly levels. Far history is IGNORE. Use a nearby macro level as the second reference level only if price can get there without first going the other way through invalidation.

Respond with ONLY valid JSON:
{
  "openTradeReviews": [
    { "id": "uuid-from-open-book", "action": "keep|cancel", "reason": "1 sentence why still valid or why cancel" }
  ],
  "multiTFInsights": {
    "${higherTimeframe}": { "summary": "2 sentences on higher timeframe bias/trend", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "${lowerTimeframe}": { "summary": "2 sentences on lower timeframe momentum/structure", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "macro": { "summary": "1-2 sentences ONLY if a weekly/monthly level is near or approaching and reachable on this path; otherwise say none relevant", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["only NEAR/APPROACHING levels, or empty"] },
    "overallSummary": "2-3 sentences on the next high-probability setup(s) or the zones to watch next"
  },
  "marketAnalysis": {
    "structure": "3-4 sentences: trend/structure on both timeframes, BOS/CHoCH, where price sits in the range and Fib OTE",
    "liquidity": "2-3 sentences: resting liquidity, unmitigated FVGs/OBs above and below with prices",
    "momentum": "2-3 sentences: RSI/MACD/Stoch/ADX/volume read and whether momentum supports continuation or reversal",
    "scenarios": [
      { "direction": "BULLISH", "trigger": "what price must do (with price)", "target": "next level(s)", "invalidation": "price that kills it" },
      { "direction": "BEARISH", "trigger": "...", "target": "...", "invalidation": "..." }
    ],
    "whatWouldCreateSetup": "1-2 sentences: the exact condition that would turn this into a valid scenario under the rules"
  },
  "bestTrades": [
    {
      "grade": "A+/A/B/C",
      "primaryTF": "${lowerTimeframe}/${higherTimeframe}",
      "direction": "LONG/SHORT",
      "htfRelationship": "with-trend/counter-trend",
      "setupStatus": "active|pending",
      "triggerZone": "e.g. 1.0800-1.0850 demand FVG",
      "triggerCondition": "e.g. price drops into the zone and reacts with local confirmation",
      "entryZone": "FVG/OB/indicator trigger zone",
      "entry": "scenario trigger price level",
      "entryConfirmType": "reclaim",
      "entryConfirmLevel": "exact reclaim price (often = entry or zone high/low)",
      "entryConfirmRationale": "e.g. tag demand then close/trade back above zone high",
      "stopLoss": "scenario invalidation price level",
      "slRationale": "why that invalidation level matters",
      "stopLiftTrigger": "price level between trigger and first reference level at which the scenario would be progressing",
      "stopLiftTo": "revised invalidation level once progressing (usually the trigger level)",
      "stopLiftRationale": "descriptive: why this level would show the scenario progressing",
      "targets": ["first reference level", "second reference level"],
      "tp1Rationale": "why the first reference level matters (nearest opposing level)",
      "tp2Rationale": "why the second reference level matters (next major level)",
      "confluenceSignals": ["signal1", "signal2", "signal3"],
      "invalidation": "what would cancel the scenario before it triggers, with price",
      "riskRewardRatio": 2.1,
      "reasoning": "neutral, descriptive: why the scenario is technically valid and what would activate it"
    }
  ]
}`;

  const systemContent =
    `${traderMode.systemPrompt}\n\nYou are working in ${traderMode.label} mode across multiple timeframes with trade horizon ${tradeHorizonMeta.label} (expected hold ${tradeHorizonMeta.expectedHold}). Apply this mode's validity criteria: ${traderMode.validityCriteria}\n\n${horizonPrompt}\n\nHigher timeframe bias is directional context and the dominant destination, not a veto. Weekly/monthly magnets only matter if they are NEAR or APPROACHING and price can reach them without first reversing the other way; far-away history must be ignored. Favour with-trend scenarios, but allow counter-trend scenarios when local structure shifts and confluence are strong enough. Every trigger level needs a concrete justification appropriate to this mode — never simply the current price. Prefer conditional (pending) scenarios with triggerZone and triggerCondition when price has not reached the level yet. For this deep dive, 'approaching' a trigger zone includes any unmitigated zone within reach of the horizon: return it as a pending (setupStatus "pending") plan rather than zero setups just because no zone is being tagged right now. The invalidation level you publish sits beyond a real swing (the next swing when the nearest is inside half the 1h ATR). Never use a fixed percent of price. If the nearest opposing level is too close for the minimum distance ratio, step the first reference level out to the next real opposing level. If it still misses, return that best candidate with tradeable false and the measured ratio instead of an empty list. Always include entryConfirmType/entryConfirmLevel (prefer reclaim after zone touch — a straight-through spike does not confirm) and stopLiftTrigger + stopLiftTo as descriptive scenario-progress levels before the first reference level. When an OPEN BOOK is provided, re-validate every id with openTradeReviews (keep|cancel) before proposing new scenarios in bestTrades; cancel stale/broken zones. Respect the user's settings: minimum illustrative distance ratio ${minRiskReward}:1 to the first reference level, minimum confluence ${minConfluence}, and require one extra confluence for counter-trend setups. Fib OTE zone (0.382-0.705), EMA proximity, OB alignment, swing pivots, BOS/CHoCH, liquidity sweeps, and trendline alignment all count as confluence signals. Return valid standalone scenarios; do not force sequencing. Always respond with valid JSON only.`;

  const openai = new OpenAI({
    baseURL: 'https://api.x.ai/v1',
    apiKey: options.apiKey,
    timeout: 250000,
  });

  // Desk uses one flagship Grok call at full reasoning. No cheaper fallback.
  const deskModel = {
    primaryModel: (process.env.XAI_DEEP_DIVE_MODEL || '').trim() || DESK_GROK_MODEL,
    reasoningEffort: DESK_GROK_REASONING_EFFORT,
  };
  console.log(`Desk Grok ${deskModel.primaryModel} reasoning=${deskModel.reasoningEffort} (no fallback model)`);
  let completion: any;
  try {
    const resp = await (openai as any).responses.create(
      buildPrimaryResponsesRequest(deskModel, systemContent, deepPrompt, 16000),
    );
    completion = responsesToCompletion(resp);
  } catch (modelError: any) {
    const detail = modelError?.message || 'Grok request failed';
    console.error(`Desk Grok ${deskModel.primaryModel} failed (no fallback):`, detail);
    throw new DeskAnalysisUnavailableError(detail);
  }

  const inputTokens = completion.usage?.prompt_tokens || 0;
  const outputTokens = completion.usage?.completion_tokens || 0;
  const estimatedCost = deepDiveCostUsd(inputTokens, outputTokens);

  let multiTFInsights: any = null;
  let bestTrades: any[] = [];
  let modelCandidates: any[] = [];
  let openTradeReviews: any[] = [];
  let gatesRelaxed = false;
  let rawTradeCount = 0;
  try {
    const message = completion.choices[0]?.message;
    const rawContent = extractTextContent(message);
    const parsed = parseDeskJsonPayload(rawContent) || {
      multiTFInsights: null,
      bestTrades: [],
      openTradeReviews: [],
    };
    multiTFInsights = parsed.multiTFInsights || null;
    const rawReviews = Array.isArray(parsed.openTradeReviews) ? parsed.openTradeReviews : [];
    // Normalize reviews; if model omitted them, default KEEP for unknown ids (safer than mass-cancel)
    const openIds = new Set(openTrades.map((t) => String(t.id)));
    openTradeReviews = rawReviews
      .map((r: any) => ({
        id: String(r.id || ''),
        action: String(r.action || '').toLowerCase() === 'cancel' ? 'cancel' : 'keep',
        reason: String(r.reason || '').slice(0, 400),
      }))
      .filter((r: any) => r.id && openIds.has(r.id));
    for (const t of openTrades) {
      if (!openTradeReviews.some((r) => r.id === String(t.id))) {
        openTradeReviews.push({
          id: String(t.id),
          action: 'keep',
          reason: 'Model omitted review — default keep',
        });
      }
    }
    const rawTrades = Array.isArray(parsed.bestTrades) ? parsed.bestTrades : [];
    rawTradeCount = rawTrades.length;
    modelCandidates = rawTrades.filter((trade: any) => {
      const dir = String(trade?.direction || '').toUpperCase();
      return dir === 'LONG' || dir === 'SHORT';
    });
  } catch (parseError) {
    console.error('System deep-dive parse failed:', parseError);
    // On parse failure, keep all open trades (do not mass-cancel)
    openTradeReviews = openTrades.map((t) => ({
      id: String(t.id),
      action: 'keep',
      reason: 'Parse failure — default keep',
    }));
  }

  const bars1h = barsByTimeframe['1h']?.length ? barsByTimeframe['1h'] : barsByTimeframe[lowerTimeframe];
  const atr1h = averageTrueRange(bars1h);
  const priced = finalizeDeskTrades({
    modelTrades: modelCandidates,
    spot: lockedSpot,
    atr1h,
    bars1h,
    barsHigher: barsByTimeframe[higherTimeframe] || [],
    higherTimeframe,
    minRiskReward,
  });
  gatesRelaxed = priced.watchOnly;
  bestTrades = annotateSetupStatus(priced.trades, lockedSpot, atr1h || parseFloat(lowerData.atr) || 0);
  if (rawTradeCount && !bestTrades.length) {
    console.warn(`System deep-dive: ${rawTradeCount} Grok idea(s) did not match this snapshot's swings`);
  }

  if (!multiTFInsights || typeof multiTFInsights !== 'object') {
    multiTFInsights = {
      overallSummary: bestTrades.length
        ? `Deep-dive found ${bestTrades.length} scenario(s) for ${symbol}.`
        : `Deep-dive completed for ${symbol}. No scenario matched the snapshot swings.`,
      [higherTimeframe]: {
        summary: `HTF bias score context: ${dominantBias}. Spot $${lockedSpot}.`,
        bias: dominantBias,
        keyLevels: [],
      },
      [lowerTimeframe]: {
        summary: `LTF execution frame. Spot $${lockedSpot}.`,
        bias: dominantBias,
        keyLevels: [],
      },
    };
  } else if (!multiTFInsights.overallSummary) {
    multiTFInsights.overallSummary = bestTrades.some((trade: any) => trade.tradeable !== false)
      ? `Deep-dive returned ${bestTrades.filter((trade: any) => trade.tradeable !== false).length} priced scenario(s).`
      : bestTrades.length
        ? 'Deep-dive returned a candidate that does not clear the distance-ratio gate.'
        : 'Deep-dive completed with no priced scenario.';
  }

  if (multiTFInsights && typeof multiTFInsights === 'object') {
    const existing = multiTFInsights.macro && typeof multiTFInsights.macro === 'object'
      ? multiTFInsights.macro
      : {};
    const modelLevels = Array.isArray(existing.keyLevels) ? existing.keyLevels.filter(Boolean) : [];
    multiTFInsights.macro = {
      ...existing,
      keyLevels: modelLevels.length ? modelLevels : macro.levels,
      summary: existing.summary
        || (macro.levels.length
          ? `Nearby/approaching weekly-monthly: ${macro.levels.slice(0, 3).join('; ')}`
          : 'No weekly/monthly level is close enough to matter on this trade.'),
    };
  }

  return {
    multiTFInsights,
    bestTrades,
    openTradeReviews,
    estimatedCost,
    tokens: { input: inputTokens, output: outputTokens },
    higherTimeframe,
    lowerTimeframe,
    tradeHorizon,
    modeId: traderMode.id,
    gatesRelaxed,
    rawTradeCount,
    macroLevels: macro.levels,
  };
}

type ChatDeepDiveInput = {
  pool: any;
  apiKey: string;
  symbol: string;
  higherTimeframe: string;
  lowerTimeframe: string;
  analysisType: string;
  traderMode: { id: string; label: string; systemPrompt: string; validityCriteria: string };
  tradeHorizon: string;
  tradeHorizonMeta: { label: string; expectedHold: string };
  horizonPrompt: string;
  minRiskReward: number;
  minConfluence: number;
  deepDiveCacheMode: string;
  pairInterval: string;
  cryptoUserId: string;
  isAdmin: boolean;
  creditsRemaining: number;
  deadlineAtMs: number;
  /** Job path: skip charging and cache writes; caller does them after the done transition. */
  jobMode?: boolean;
};


async function runChatDeepDive(input: ChatDeepDiveInput) {
  const {
    pool,
    apiKey,
    symbol,
    higherTimeframe,
    lowerTimeframe,
    analysisType,
    traderMode,
    tradeHorizon,
    tradeHorizonMeta,
    horizonPrompt,
    minRiskReward,
    minConfluence,
    deepDiveCacheMode,
    pairInterval,
    cryptoUserId,
    isAdmin,
    creditsRemaining,
    deadlineAtMs,
  } = input;

  const consumeAiToken = async () => {
    if (isAdmin) return 999;
    await pool.query(
      'UPDATE crypto_subscriptions SET ai_credits = ai_credits + 1, updated_at = NOW() WHERE user_id = $1',
      [cryptoUserId],
    );
    return Math.max(0, creditsRemaining - 1);
  };

    const requestedFrames = Array.from(new Set([lowerTimeframe, higherTimeframe]));
    const barsByTimeframe = Object.fromEntries(
      await Promise.all(
        requestedFrames.map(async (tf) => [tf, await fetchBarsForTF(symbol, tf)])
      )
    ) as Record<string, any[]>;

    const lowerData = computeIndicators(barsByTimeframe[lowerTimeframe]);
    const higherData = computeIndicators(barsByTimeframe[higherTimeframe]);

    const fmtTF = (label: string, d: ReturnType<typeof computeIndicators>) => `
**${label} (${label === higherTimeframe ? 'Higher TF bias' : 'Lower TF execution'}):**
- Price: $${d.currentPrice}, ATR(14): $${d.atr}, RSI: ${d.rsi}, MACD hist: ${d.macd.histogram}${d.macd.crossover !== 'none' ? ` (${d.macd.crossover})` : ''}
- Stoch: %K ${d.stoch.k}, %D ${d.stoch.d}${d.stoch.crossover !== 'none' ? ` (${d.stoch.crossover})` : ''} | ADX: ${d.adx}
- Volume Profile: POC $${d.poc} | VAH $${d.vah} | VAL $${d.val}
- VWAP: $${d.vwap} | OBV: ${d.obv} | BOS: ${d.bos} | CHoCH: ${d.choch}
- Bullish FVGs: ${d.bullFVGs} | Bearish FVGs: ${d.bearFVGs}
- Bullish OBs: ${d.bullOBs} | Bearish OBs: ${d.bearOBs}
- Swing Highs: ${d.swingHighs} | Swing Lows: ${d.swingLows}
- EMAs: 20=$${d.ema20} 50=$${d.ema50} 200=$${d.ema200} | EMA confluence: ${d.emaConf}
- Fib OTE zone (0.382-0.705): ${d.fibOteZone}${d.inFibOte ? ' ← price IN OTE' : ''}
- Range: $${d.recentLow} - $${d.recentHigh}`;
    const htfBiasScore = (() => {
      let score = 0;
      const higherRsi = parseFloat(higherData.rsi);
      const lowerRsi = parseFloat(lowerData.rsi);
      if (higherRsi > 55) score += 2;
      else if (higherRsi < 45) score -= 2;
      if (lowerRsi > 55) score += 1;
      else if (lowerRsi < 45) score -= 1;
      if (parseFloat(higherData.macd.histogram) > 0) score += 2;
      else if (parseFloat(higherData.macd.histogram) < 0) score -= 2;
      if (parseFloat(lowerData.macd.histogram) > 0) score += 1;
      else if (parseFloat(lowerData.macd.histogram) < 0) score -= 1;
      return score;
    })();
    const dominantBias = htfBiasScore >= 2 ? 'BULLISH' : htfBiasScore <= -2 ? 'BEARISH' : 'NEUTRAL';

    const generalPrompt = `Symbol: ${symbol} | General multi-timeframe overview
Higher timeframe: ${higherTimeframe}
Lower timeframe: ${lowerTimeframe}
${fmtTF(higherTimeframe, higherData)}
${fmtTF(lowerTimeframe, lowerData)}

Give a concise at-a-glance analysis only. Do NOT produce a trade plan, trigger/invalidation levels, targets, or risk/reward.
- Higher timeframe: focus on dominant bias/trend and key levels.
- Lower timeframe: focus on momentum/structure, alignment with the higher timeframe, and nearby trigger levels.
- Keep summaries brief and actionable.

Respond with ONLY valid JSON:
{
  "multiTFInsights": {
    "${higherTimeframe}": { "summary": "1-2 sentences on higher timeframe bias/trend", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "${lowerTimeframe}": { "summary": "1-2 sentences on lower timeframe momentum/structure", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "overallSummary": "1-2 sentences on alignment between the two timeframes and what matters next"
  }
}`;

    const counterTrendMinConfluence = minConfluence + 1;
    const deepPrompt = `Symbol: ${symbol} | Multi-timeframe technical scenario search (educational, not advice)
Dominant bias from ${higherTimeframe}: ${dominantBias}
${horizonPrompt}
${fmtTF(higherTimeframe, higherData)}
${fmtTF(lowerTimeframe, lowerData)}

**TECHNICAL SCENARIO RULES — MANDATORY** (output is general educational analysis; JSON field names are legacy labels for neutral chart levels)
1. ${higherTimeframe} sets directional context and the dominant destination; it is NOT a hard veto.
2. Favour with-trend setups and tag them as "with-trend". Counter-trend setups are allowed when local structure and confluence justify them; tag them as "counter-trend" and require a higher bar.
3. Explicitly detect reversal/structure-shift triggers: a higher-low after a downtrend can trigger a LONG, and a lower-high after an uptrend can trigger a SHORT, even against the HTF bias.
4. Map the NEXT high-probability setup(s), even if price has not reached the zone yet. Pending/conditional plans are valid and should be returned.
5. For pending setups, include triggerZone and triggerCondition that describe what price must do before the setup activates.
5b. ${DEEP_DIVE_SETUP_STATUS_RULES}
6. TRIGGER LEVEL (entry field): must be at a concrete structural/indicator level appropriate to the selected trader mode — never simply the current price. Use ${lowerTimeframe} for timing/trigger even on swing/position horizons.
7. SCENARIO CONFIRMATION (MANDATORY): a raw spike through the level does not confirm the scenario. Define how price would confirm it.
   - entryConfirmType: usually "reclaim" (preferred). Use "touch" only for rare market-order style plans.
   - entryConfirmLevel: after the entry zone is tagged, price would need to reclaim this level before the scenario counts as confirmed (bullish: back above this price; bearish: back below). Often equal to entry, or slightly past entry (e.g. close above wick high of the zone / break of the micro-swing that formed the entry).
   - entryConfirmRationale: technique-specific rule in plain language (e.g. "tag FVG then close back above zone high", "sweep liquidity then reclaim prior low").
   - A wick through the entry zone is the sweep, not a cancel. Stay pending/armed until reclaim.
   - stopLoss is the scenario invalidation level. The tracker keeps that price; it does not move it to the wick.
   - The idea is invalid only if price closes through that stop, or the target already printed before confirm.
8. INVALIDATION LEVEL (stopLoss field): place it beyond the origin swing of the unmitigated zone named in the data. LONG: below that origin. SHORT: above that origin. If the only valid invalidation level is inside half the lower-timeframe ATR, return an empty bestTrades array. Do not use a nearby wick or a percent of price.
9. TARGETS: level-to-level at the horizon's scale. TP1 nearest valid opposing level for this horizon; TP2 next major level. On swing/position prefer ${higherTimeframe} levels. Min R/R is measured to TP1 (not TP2).
10. SCENARIO PROGRESS LEVEL (MANDATORY on every scenario, descriptive only): a structural level between confirmation and the first reference level at which the scenario would be considered progressing, and the revised invalidation level from then on. Fields: stopLiftTrigger + stopLiftTo + stopLiftRationale.
   - stopLiftTrigger: between the trigger level and the first reference level (bullish: above the trigger; bearish: below).
   - stopLiftTo: the revised invalidation level, usually the trigger level. Must be tighter than the original invalidation.
11. CONFLUENCE SCORING: Fib OTE zone overlap, EMA proximity, OB alignment, swing pivot alignment, BOS/CHoCH, liquidity sweep, and trendline alignment each count as a confluence signal. More confluences = higher grade.
12. Only include scenarios with an illustrative distance ratio ≥ ${minRiskReward} to TP1. With-trend setups need at least ${minConfluence} confirming signal${minConfluence === 1 ? '' : 's'}; counter-trend setups need at least ${counterTrendMinConfluence}.
13. Return the valid standalone setup(s) you actually find. Do NOT force sequenced or linked scenarios. You MAY mention a natural flow into another zone in overallSummary, but never withhold a good standalone setup for lack of a second leg.
14. If no valid scenario exists yet, return an empty bestTrades array and use overallSummary plus keyLevels to explain the key zones to watch next.
15. Expected hold should match the horizon (${tradeHorizonMeta.expectedHold}).

Respond with ONLY valid JSON:
{
  "multiTFInsights": {
    "${higherTimeframe}": { "summary": "2 sentences on higher timeframe bias/trend", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "${lowerTimeframe}": { "summary": "2 sentences on lower timeframe momentum/structure", "bias": "BULLISH/BEARISH/NEUTRAL", "keyLevels": ["..."] },
    "overallSummary": "2 sentences on the next high-probability setup(s) or the zones to watch next"
  },
  "bestTrades": [
    {
      "grade": "A+/A/B/C",
      "primaryTF": "${lowerTimeframe}/${higherTimeframe}",
      "direction": "LONG/SHORT",
      "htfRelationship": "with-trend/counter-trend",
      "setupStatus": "active|pending",
      "triggerZone": "e.g. 1.0800-1.0850 demand FVG",
      "triggerCondition": "e.g. price drops into the zone and reacts with local confirmation",
      "entryZone": "FVG/OB/indicator trigger zone",
      "entry": "scenario trigger price level",
      "entryConfirmType": "reclaim",
      "entryConfirmLevel": "exact reclaim price (often = entry or zone high/low)",
      "entryConfirmRationale": "e.g. tag demand then close/trade back above zone high",
      "stopLoss": "scenario invalidation price level",
      "slRationale": "why that invalidation level matters",
      "stopLiftTrigger": "price level between trigger and first reference level at which the scenario would be progressing",
      "stopLiftTo": "revised invalidation level once progressing (usually the trigger level)",
      "stopLiftRationale": "descriptive: why this level would show the scenario progressing",
      "targets": ["first reference level", "second reference level"],
      "tp1Rationale": "why the first reference level matters (nearest opposing level)",
      "tp2Rationale": "why the second reference level matters (next major level)",
      "confluenceSignals": ["signal1", "signal2", "signal3"],
      "invalidation": "what would cancel the scenario before it triggers, with price",
      "riskRewardRatio": 2.1,
      "reasoning": "neutral, descriptive: why the scenario is technically valid and what would activate it"
    }
  ]
}`;

    console.log(`🤖 Calling xAI ${analysisType === 'general' ? XAI_PRIMARY_MODEL : `${DEEP_DIVE_MODEL.primaryModel} (effort ${DEEP_DIVE_MODEL.reasoningEffort})`} for multi-TF analysis...`);
    const startTime = Date.now();
    const primaryTimeoutMs = primaryCallTimeoutMs(deadlineAtMs, startTime);
    if (primaryTimeoutMs <= 0) {
      throw new Error('Deep-dive deadline exceeded before the model call');
    }

    const openai = new OpenAI({
      baseURL: 'https://api.x.ai/v1',
      apiKey: apiKey,
      timeout: primaryTimeoutMs,
      maxRetries: 0,
    });

    let completion: any;
    const systemContent = analysisType === 'general'
      ? `You are a concise crypto market analyst. Compare the higher and lower timeframe, explain bias, momentum, structure, and key levels, and keep it lightweight. Never produce a trade plan or tell the reader what to do. Always respond with valid JSON only.`
      : `${traderMode.systemPrompt}\n\nYou are working in ${traderMode.label} mode across multiple timeframes with trade horizon ${tradeHorizonMeta.label} (expected hold ${tradeHorizonMeta.expectedHold}). Apply this mode's validity criteria: ${traderMode.validityCriteria}\n\n${horizonPrompt}\n\nHigher timeframe bias is directional context and the dominant destination, not a veto. Favour with-trend scenarios, but allow counter-trend scenarios when local structure shifts and confluence are strong enough. Every trigger level needs a concrete justification appropriate to this mode — never simply the current price. Prefer conditional (pending) scenarios with triggerZone and triggerCondition when price has not reached the level yet. For this deep dive, 'approaching' a trigger zone includes any unmitigated zone within reach of the horizon: return it as a pending (setupStatus "pending") plan rather than zero setups just because no zone is being tagged right now. The invalidation level you publish is beyond the origin swing of the unmitigated zone. If that invalidation level is inside half the lower-timeframe ATR, do not return the scenario. Always include entryConfirmType/entryConfirmLevel (prefer reclaim after zone touch — a straight-through spike does not confirm) and stopLiftTrigger + stopLiftTo as descriptive scenario-progress levels before the first reference level. Respect the user's settings: minimum illustrative distance ratio ${minRiskReward}:1 to the first reference level, minimum confluence ${minConfluence}, and require one extra confluence for counter-trend setups. Fib OTE zone (0.382-0.705), EMA proximity, OB alignment, swing pivots, BOS/CHoCH, liquidity sweeps, and trendline alignment all count as confluence signals. Return valid standalone scenarios; do not force sequencing. Always respond with valid JSON only.`;
    try {
      if (analysisType === 'general') {
        completion = await openai.chat.completions.create({
          model: XAI_PRIMARY_MODEL,
          messages: [
            { role: 'system', content: withScenarioFraming(systemContent) },
            { role: 'user', content: generalPrompt }
          ],
          temperature: 0.2,
          max_tokens: 1200
        }, { timeout: primaryTimeoutMs, maxRetries: 0, signal: AbortSignal.timeout(primaryTimeoutMs) });
      } else {
        const resp = await (openai as any).responses.create(
          buildPrimaryResponsesRequest(DEEP_DIVE_MODEL, systemContent, deepPrompt, 16000),
          { timeout: primaryTimeoutMs, maxRetries: 0, signal: AbortSignal.timeout(primaryTimeoutMs) },
        );
        completion = responsesToCompletion(resp);
        console.log(`🧠 ${DEEP_DIVE_MODEL.primaryModel} (effort ${DEEP_DIVE_MODEL.reasoningEffort}) reasoning tokens: ${completion.usage.reasoning_tokens}`);
      }
    } catch (primaryModelError: any) {
      if (analysisType !== 'general') {
        // Deep dives have no fallback model: fail the run (no charge, no cache).
        throw new Error(`${DEEP_DIVE_MODEL.primaryModel} failed: ${primaryModelError?.message || 'unknown error'}`);
      }
      const fallbackTimeoutMs = fallbackCallTimeoutMs(deadlineAtMs, Date.now());
      if (fallbackTimeoutMs == null) {
        throw new Error(`${XAI_PRIMARY_MODEL} failed and fallback skipped (deadline): ${primaryModelError?.message || 'unknown error'}`);
      }
      console.warn(`⚠️ ${XAI_PRIMARY_MODEL} failed (${primaryModelError.message}), falling back to ${XAI_FALLBACK_MODEL} (${fallbackTimeoutMs}ms)`);
      completion = await openai.chat.completions.create({
        model: XAI_FALLBACK_MODEL,
        messages: [
          { role: 'system', content: withScenarioFraming(systemContent) },
          { role: 'user', content: generalPrompt }
        ],
        temperature: 0.3,
        max_tokens: 1200
      }, { timeout: fallbackTimeoutMs, maxRetries: 0, signal: AbortSignal.timeout(fallbackTimeoutMs) });
    }

    const duration = Date.now() - startTime;
    const inputTokens = completion.usage?.prompt_tokens || 0;
    const outputTokens = completion.usage?.completion_tokens || 0;
    const estimatedCost = analysisType === 'general'
      ? (inputTokens / 1_000_000 * 2) + (outputTokens / 1_000_000 * 10)
      : deepDiveCostUsd(inputTokens, outputTokens);

    console.log(`✅ Multi-TF analysis complete (${duration}ms, ~$${estimatedCost.toFixed(6)})`);

    let parsedResult: { multiTFInsights: any; bestTrades: any[]; marketAnalysis?: any; nearMissSetups?: any[] };
    try {
      let rawContent = extractTextContent(completion.choices[0]?.message);
      rawContent = rawContent.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch && analysisType !== 'general') throw new Error('model returned no JSON object');
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { multiTFInsights: null, bestTrades: [] };
      if (analysisType !== 'general' && (!parsed || typeof parsed !== 'object' || !parsed.multiTFInsights)) {
        throw new Error('model JSON missing multiTFInsights');
      }

      const rawTrades = Array.isArray(parsed.bestTrades) ? parsed.bestTrades : [];
      const nearMissSetups: any[] = [];
      const filteredTrades = analysisType === 'general'
      ? []
      : rawTrades
          .map((t: any) => {
            const entryNum = parseFloat(String(t.entry).replace(/[^0-9.-]/g, '')) || 0;
            const slNum = parseFloat(String(t.stopLoss).replace(/[^0-9.-]/g, '')) || 0;
            const tp1Num = parseFloat(String(t.targets?.[0]).replace(/[^0-9.-]/g, '')) || 0;
            const risk = Math.abs(entryNum - slNum);
            const reward = Math.abs(tp1Num - entryNum);
            const rr = risk > 0 && reward > 0 ? reward / risk : 0;
            const derivedRelationship = t.htfRelationship === 'counter-trend' || t.htfRelationship === 'with-trend'
              ? t.htfRelationship
              : ((dominantBias === 'BULLISH' && t.direction === 'LONG') || (dominantBias === 'BEARISH' && t.direction === 'SHORT')
                  ? 'with-trend'
                  : 'counter-trend');
            const confluenceCount = Array.isArray(t.confluenceSignals)
              ? t.confluenceSignals.length
              : Number(t.confluenceCount ?? 0);
            return {
              ...t,
              htfRelationship: derivedRelationship,
              confluenceCount,
              riskRewardRatio: parseFloat(rr.toFixed(2)),
              _rr: rr,
              _requiredConfluence: derivedRelationship === 'counter-trend' ? counterTrendMinConfluence : minConfluence,
            };
          })
          .filter((t: any) => {
            const reason = nearMissReason(t._rr, t.confluenceCount, minRiskReward, t._requiredConfluence);
            if (reason) nearMissSetups.push(toNearMissSetup(t, t._rr, reason));
            return !reason;
          })
          .map(({ _rr, _requiredConfluence, ...t }: any) => t);
      const annotatedTrades = annotateSetupStatus(
        filteredTrades,
        Number(lowerData.currentPrice),
        parseFloat(lowerData.atr) || 0,
      );

      parsedResult = {
        multiTFInsights: parsed.multiTFInsights || null,
        bestTrades: annotatedTrades,
        marketAnalysis: analysisType === 'general' ? null : normaliseMarketAnalysis(parsed.marketAnalysis),
        nearMissSetups: nearMissSetups.slice(0, 3),
      };
    } catch (parseError: any) {
      console.error('Failed to parse Grok response:', parseError?.message || parseError);
      // Deep dive: invalid output fails the run before any credit/cache write.
      if (analysisType !== 'general') throw new Error(`invalid model JSON: ${parseError?.message || 'parse error'}`);
      parsedResult = { multiTFInsights: null, bestTrades: [] };
    }

    const remainingAfterRun = input.jobMode
      ? (isAdmin ? 999 : Math.max(0, creditsRemaining - 1))
      : analysisType === 'deep' || analysisType === 'general'
        ? await consumeAiToken()
        : creditsRemaining;

    const writeDeepCache = async () => {
      try {
      await pool.query(
        `INSERT INTO crypto_scan_cache (
           id, symbol, interval, mode, scores, ai_narration, higher_timeframe, lower_timeframe, created_at, updated_at
         ) VALUES (
           gen_random_uuid(), $1, $2, $3, '{}'::jsonb, $4::jsonb, $5, $6, NOW(), NOW()
         )
         ON CONFLICT (symbol, interval, mode)
         DO UPDATE SET
           ai_narration = EXCLUDED.ai_narration,
           higher_timeframe = EXCLUDED.higher_timeframe,
           lower_timeframe = EXCLUDED.lower_timeframe,
           updated_at = NOW()`,
        [
          symbol,
          pairInterval,
          deepDiveCacheMode,
          JSON.stringify({
            multiTFInsights: parsedResult.multiTFInsights,
            bestTrades: parsedResult.bestTrades || [],
            marketAnalysis: parsedResult.marketAnalysis ?? null,
            nearMissSetups: parsedResult.nearMissSetups ?? [],
            estimatedCost,
            tokens: { input: inputTokens, output: outputTokens },
            tradeHorizon,
          }),
          higherTimeframe,
          lowerTimeframe,
        ],
      );
      const existingCache = await pool.query(
        `SELECT id FROM crypto_ai_analyses WHERE user_id = $1 AND symbol = $2 AND interval = 'multi-tf'`,
        [cryptoUserId, symbol]
      );

      const cacheData = {
        multiTFInsights: parsedResult.multiTFInsights,
        tradeAlerts: parsedResult.bestTrades || [],
        confluence: ''
      };

      if (existingCache.rows.length > 0) {
        await pool.query(
          `UPDATE crypto_ai_analyses SET market_insights = $1::jsonb, updated_at = NOW() WHERE user_id = $2 AND symbol = $3 AND interval = 'multi-tf'`,
          [JSON.stringify(cacheData), cryptoUserId, symbol]
        );
      } else {
        await pool.query(
          `INSERT INTO crypto_ai_analyses (id, user_id, symbol, interval, market_insights, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, 'multi-tf', $3::jsonb, NOW(), NOW())`,
          [cryptoUserId, symbol, JSON.stringify(cacheData)]
        );
      }
      console.log('💾 Multi-TF analysis cached for', symbol);
    } catch (cacheError) {
      console.error('Failed to cache multi-TF analysis:', cacheError);
    }
    };
    if (analysisType === 'deep' && !input.jobMode) await writeDeepCache();
    await logAiOutputBounded(pool, { userId: cryptoUserId, symbol, timeframe: pairInterval, mode: analysisType === 'deep' ? deepDiveCacheMode : 'general', analysisType, channel: 'web', cached: false, output: { multiTFInsights: parsedResult.multiTFInsights, bestTrades: parsedResult.bestTrades || [] } });

    const body = {
      success: true as const,
      multiTFInsights: parsedResult.multiTFInsights,
      bestTrades: parsedResult.bestTrades || [],
      marketAnalysis: parsedResult.marketAnalysis ?? null,
      nearMissSetups: parsedResult.nearMissSetups ?? [],
      estimatedCost,
      tokens: { input: inputTokens, output: outputTokens },
      creditsRemaining: remainingAfterRun,
    };
    return { body, writeDeepCache };
}

const DEEP_DIVE_WRITE_MIN_MS = 3_000;

async function runDeepDiveJob(jobId: string, input: Omit<ChatDeepDiveInput, 'pool'>): Promise<void> {
  let pool: any = null;
  try {
    pool = await getDb();
    await completeDeepDiveJob(
      pool,
      jobId,
      () => runChatDeepDive({ ...input, pool, jobMode: true }),
      () => input.deadlineAtMs - Date.now() >= DEEP_DIVE_WRITE_MIN_MS,
    );
  } catch (error: any) {
    console.error('Deep-dive job crashed:', error?.message || 'unknown error');
    if (pool) {
      try { await markJobError(pool, jobId, DEEP_DIVE_FAILED_MESSAGE); } catch { /* best effort */ }
    }
  } finally {
    try { await pool?.end(); } catch { /* worker pool already closed */ }
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const requestStartedAt = Date.now();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = await verifyAuth(req);
  if (!auth) return res.status(401).json({ error: 'Authentication required' });

  const { email } = auth;
  const isAdmin = email === ADMIN_EMAIL;
  let pool: any = null;

  console.log('📥 Multi-TF Order flow alerts API called for:', email);

  try {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: 'AI service not configured', available: false });
    }
    const {
      DEFAULT_CRYPTO_AI_HIGHER_TIMEFRAME,
      DEFAULT_CRYPTO_AI_LOWER_TIMEFRAME,
      DEFAULT_CRYPTO_AI_TRADE_HORIZON,
      normalizeCryptoAiPair,
      encodeCryptoAiPairInterval,
      encodeCryptoAiDeepDiveMode,
      buildCryptoAiHorizonPromptBlock,
      getCryptoAiTradeHorizon,
      isCryptoAiCacheFresh,
      isCryptoAiDeepDiveCacheFresh,
      getCryptoAiDeepDiveTtlMinutes,
    } = await import('../_lib/cryptoAiConfig.js');

    const {
      symbol,
      timeframes = ['15m', '1d'],
      higherTimeframe: requestedHigherTimeframe,
      lowerTimeframe: requestedLowerTimeframe,
      analysisType = 'deep',
      mode: requestedMode,
      tradeHorizon: requestedTradeHorizon,
    } = req.body;
    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }
    const fallbackFrames = Array.isArray(timeframes) ? timeframes : [];
    const normalizedPair = normalizeCryptoAiPair(
      requestedHigherTimeframe || fallbackFrames[1] || DEFAULT_CRYPTO_AI_HIGHER_TIMEFRAME,
      requestedLowerTimeframe || fallbackFrames[0] || DEFAULT_CRYPTO_AI_LOWER_TIMEFRAME,
    );
    const lowerTimeframe = normalizedPair.lowerTimeframe;
    const higherTimeframe = normalizedPair.higherTimeframe;

    // Resolve the selected AI trader mode so multi-TF analysis uses the same lens.
    const { getAiTraderMode } = await import('../_lib/aiTraderModes.js');
    const traderMode = getAiTraderMode(requestedMode);

    pool = await getDb();

    const userResult = await pool.query('SELECT id FROM crypto_users WHERE email = $1', [email]);
    if (userResult.rows.length === 0) {
      await pool.end();
      return res.status(404).json({ error: 'User not found' });
    }

    const cryptoUserId = userResult.rows[0].id;

    const subResult = await pool.query(
      `SELECT tier, ai_credits, ai_credits_reset_at, min_risk_reward, min_confluence, ai_trade_horizon
       FROM crypto_subscriptions WHERE user_id = $1`,
      [cryptoUserId]
    );

    const subscription = subResult.rows[0];
    const tier = subscription?.tier || 'free';

    if (tier === 'free' || tier === 'beginner') {
      await pool.end();
      return res.status(403).json({ 
        error: 'Upgrade required',
        message: 'AI Analysis is on Core, Pro, and Elite. Charts and indicators stay free — upgrade only if you want AI trade ideas.',
        requireUpgrade: true
      });
    }

    const { MONTHLY_AI_CREDITS } = await import('../../shared/aiUsageTiers.js');
    const aiLimit = MONTHLY_AI_CREDITS[tier] || 0;
    let aiCreditsUsed = subscription?.ai_credits || 0;

    const now = new Date();
    const resetAt = subscription?.ai_credits_reset_at ? new Date(subscription.ai_credits_reset_at) : null;
    const shouldReset = !resetAt || (resetAt.getMonth() !== now.getMonth() || resetAt.getFullYear() !== now.getFullYear());
    
    if (shouldReset && subscription) {
      aiCreditsUsed = 0;
      await pool.query('UPDATE crypto_subscriptions SET ai_credits = 0, ai_credits_reset_at = NOW() WHERE user_id = $1', [cryptoUserId]);
    }

    const creditsRemaining = isAdmin ? 999 : (aiLimit - aiCreditsUsed);
    const consumeAiToken = async () => {
      if (isAdmin) return 999;
      await pool.query(
        'UPDATE crypto_subscriptions SET ai_credits = ai_credits + 1, updated_at = NOW() WHERE user_id = $1',
        [cryptoUserId],
      );
      return Math.max(0, creditsRemaining - 1);
    };
    const minRiskReward = Number(subscription?.min_risk_reward ?? AI_MIN_RISK_REWARD_RATIO);
    const minConfluence = Number(subscription?.min_confluence ?? 3);
    const tradeHorizonMeta = getCryptoAiTradeHorizon(
      requestedTradeHorizon ?? subscription?.ai_trade_horizon ?? DEFAULT_CRYPTO_AI_TRADE_HORIZON,
    );
    const tradeHorizon = tradeHorizonMeta.id;
    const deepDiveCacheMode = encodeCryptoAiDeepDiveMode(traderMode.id, tradeHorizon);
    const horizonPrompt = buildCryptoAiHorizonPromptBlock(tradeHorizon, higherTimeframe, lowerTimeframe);
    if (!isAdmin && creditsRemaining <= 0) {
      await pool.end();
      return res.status(403).json({ 
        error: 'No AI credits remaining',
        message: 'You have used all your monthly AI tokens. Each general analysis or deep dive uses 1 token.',
        creditsRemaining: 0
      });
    }

    const pairInterval = encodeCryptoAiPairInterval(higherTimeframe, lowerTimeframe);
    console.log(`📊 Multi-TF Analysis for ${symbol}: ${higherTimeframe}/${lowerTimeframe} (${analysisType}, horizon=${tradeHorizon})`);

    if (analysisType === 'deep') {
      // A recent done job is the source of truth for anyone re-POSTing (e.g. after a lost 202)
      // and covers the window between the done write and the cache write. Charge via the
      // idempotent waiter flag so a waiter already charged by the worker is never charged again.
      const jobKey = { symbol, higherTimeframe, lowerTimeframe, mode: deepDiveCacheMode };
      const recentDone = await serveRecentDoneJob(
        pool,
        jobKey,
        cryptoUserId,
        isAdmin,
        getCryptoAiDeepDiveTtlMinutes(lowerTimeframe) * 60,
      );
      if (recentDone) {
        await pool.end();
        pool = null;
        const r: any = recentDone.result || {};
        return res.json({
          ...r,
          success: true,
          cached: true,
          creditsRemaining: isAdmin ? 999 : Math.max(0, creditsRemaining - (recentDone.charged ? 1 : 0)),
        });
      }

      const cachedResult = await pool.query(
        `SELECT ai_narration, updated_at
         FROM crypto_scan_cache
         WHERE symbol = $1
           AND higher_timeframe = $2
           AND lower_timeframe = $3
           AND mode = $4
         LIMIT 1`,
        [symbol, higherTimeframe, lowerTimeframe, deepDiveCacheMode],
      );

      const cachedRow = cachedResult.rows[0];
      if (cachedRow && isCryptoAiDeepDiveCacheFresh(cachedRow.updated_at, lowerTimeframe)) {
        if (!isAdmin) {
          await pool.query('UPDATE crypto_subscriptions SET ai_credits = ai_credits + 1, updated_at = NOW() WHERE user_id = $1', [cryptoUserId]);
        }

        const aiNarration = typeof cachedRow.ai_narration === 'string'
          ? JSON.parse(cachedRow.ai_narration)
          : (cachedRow.ai_narration || {});

        await logAiOutputBounded(pool, { userId: cryptoUserId, symbol, timeframe: pairInterval, mode: deepDiveCacheMode, analysisType, channel: 'web', cached: true, output: { multiTFInsights: aiNarration.multiTFInsights || null, bestTrades: Array.isArray(aiNarration.bestTrades) ? aiNarration.bestTrades : [] } });
        await pool.end();
        return res.json({
          success: true,
          cached: true,
          multiTFInsights: aiNarration.multiTFInsights || null,
          bestTrades: Array.isArray(aiNarration.bestTrades) ? aiNarration.bestTrades : [],
          marketAnalysis: aiNarration.marketAnalysis ?? null,
          nearMissSetups: Array.isArray(aiNarration.nearMissSetups) ? aiNarration.nearMissSetups : [],
          estimatedCost: Number(aiNarration.estimatedCost ?? 0),
          tokens: aiNarration.tokens || { input: 0, output: 0 },
          creditsRemaining: isAdmin ? 999 : Math.max(0, creditsRemaining - 1),
        });
      }

      const joined = await startOrJoinDeepDiveJob(pool, jobKey, cryptoUserId, isAdmin);
      const jobId = joined.jobId;
      if (!joined.created) {
        await pool.end();
        pool = null;
        return res.status(202).json({ jobId, status: joined.status, deduped: true });
      }
      const deadlineAtMs = requestStartedAt + DEEP_DIVE_DEADLINE_MS;
      const jobInput = {
        apiKey,
        symbol,
        higherTimeframe,
        lowerTimeframe,
        analysisType: 'deep',
        traderMode,
        tradeHorizon,
        tradeHorizonMeta,
        horizonPrompt,
        minRiskReward,
        minConfluence,
        deepDiveCacheMode,
        pairInterval,
        cryptoUserId,
        isAdmin,
        creditsRemaining,
        deadlineAtMs,
      };
      // Request pool stops here. The worker opens and ends its own pool.
      try { await pool.end(); } catch { /* request pool already closed */ }
      pool = null;
      try {
        waitUntil(runDeepDiveJob(jobId, jobInput));
      } catch (waitError: any) {
        console.error('waitUntil unavailable:', waitError?.message || 'unknown error');
        try {
          const errPool = await getDb();
          try { await markJobError(errPool, jobId, 'Could not start background job'); } finally { await errPool.end(); }
        } catch { /* best effort */ }
        return res.status(503).json({ error: 'Deep-dive could not start; please retry.', success: false });
      }
      return res.status(202).json({ jobId, status: 'pending' });
    }

    if (analysisType === 'general') {
      const cachedResult = await pool.query(
        `SELECT ai_narration, snapshots, updated_at
         FROM crypto_scan_cache
         WHERE symbol = $1 AND interval = $2 AND mode = 'general'
         LIMIT 1`,
        [symbol, pairInterval],
      );

      const cachedRow = cachedResult.rows[0];
      if (cachedRow && isCryptoAiCacheFresh(cachedRow.updated_at)) {
        const snapshots = Array.isArray(cachedRow.snapshots) ? cachedRow.snapshots : [];
        const aiNarration = typeof cachedRow.ai_narration === 'string' ? JSON.parse(cachedRow.ai_narration) : (cachedRow.ai_narration || {});
        const remaining = await consumeAiToken();
        await logAiOutputBounded(pool, { userId: cryptoUserId, symbol, timeframe: pairInterval, mode: 'general', analysisType, channel: 'web', cached: true, output: { multiTFInsights: aiNarration.multiTFInsights || null } });
        await pool.end();
        return res.json({
          success: true,
          cached: true,
          multiTFInsights: aiNarration.multiTFInsights || null,
          bestTrades: [],
          estimatedCost: 0,
          tokens: { input: 0, output: 0 },
          creditsRemaining: remaining,
          sessionBoard: {
            session: aiNarration.session || null,
            refreshedAt: cachedRow.updated_at,
            snapshots,
          },
        });
      }

      try {
        const generated = await runGeneralPairRefresh(pool, apiKey, symbol, higherTimeframe, lowerTimeframe);
        const remaining = await consumeAiToken();
        await logAiOutputBounded(pool, { userId: cryptoUserId, symbol, timeframe: pairInterval, mode: 'general', analysisType, channel: 'web', cached: false, output: { multiTFInsights: generated.multiTFInsights } });
        await pool.end();
        return res.json({
          success: true,
          cached: false,
          multiTFInsights: generated.multiTFInsights,
          bestTrades: [],
          estimatedCost: generated.estimatedCost,
          tokens: generated.tokens,
          creditsRemaining: remaining,
          sessionBoard: {
            session: generated.session,
            refreshedAt: generated.refreshedAt,
            snapshots: generated.snapshots,
          },
        });
      } catch (generalError: any) {
        if (cachedRow) {
          const snapshots = Array.isArray(cachedRow.snapshots) ? cachedRow.snapshots : [];
          const aiNarration = typeof cachedRow.ai_narration === 'string' ? JSON.parse(cachedRow.ai_narration) : (cachedRow.ai_narration || {});
          const remaining = await consumeAiToken();
          await logAiOutputBounded(pool, { userId: cryptoUserId, symbol, timeframe: pairInterval, mode: 'general', analysisType, channel: 'web', cached: true, output: { multiTFInsights: aiNarration.multiTFInsights || null } });
          await pool.end();
          return res.json({
            success: true,
            cached: true,
            multiTFInsights: aiNarration.multiTFInsights || null,
            bestTrades: [],
            estimatedCost: 0,
            tokens: { input: 0, output: 0 },
            creditsRemaining: remaining,
            sessionBoard: {
              session: aiNarration.session || null,
              refreshedAt: cachedRow.updated_at,
              snapshots,
            },
          });
        }
        throw generalError;
      }
    }

    const { body: deepBody } = await runChatDeepDive({
      pool,
      apiKey,
      symbol,
      higherTimeframe,
      lowerTimeframe,
      analysisType,
      traderMode,
      tradeHorizon,
      tradeHorizonMeta,
      horizonPrompt,
      minRiskReward,
      minConfluence,
      deepDiveCacheMode,
      pairInterval,
      cryptoUserId,
      isAdmin,
      creditsRemaining,
      deadlineAtMs: requestStartedAt + DEEP_DIVE_DEADLINE_MS,
    });
    await pool.end();
    pool = null;
    return res.json(deepBody);

  } catch (error: any) {
    console.error('❌ Multi-TF analysis error:', error);
    try { await pool?.end(); } catch {}
    const isDeep = req.body?.analysisType !== 'general';
    res.status(500).json({ error: isDeep ? DEEP_DIVE_FAILED_MESSAGE : error.message, success: false });
  }
}

export const config = {
  maxDuration: 300,
  memory: 1024,
};
