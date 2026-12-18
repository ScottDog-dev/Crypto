// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Desk sections all read one shared spot and one candle snapshot.
 * Previous-session text is that session's OHLC, not a copy of the cross-timeframe writeup.
 */
import { TECHNICAL_SCENARIO_DISCLAIMER } from './scenarioDisclaimer.js';
import { tradeEmbeds, type DiscordEmbed, type DiscordTrade } from './discordWebhook.js';
import {
  collectStructureLevels,
  formatDeskPrice,
  type DeskBar,
} from './deskStructureSetups.js';

export type DeskSection = { summary?: string; bias?: string; keyLevels?: string[] };

/** Posted when the single Grok call fails. No trade ideas and no backup model. */
export function deskUnavailableContent(symbol: string): string {
  return `**${symbol} · Pre-London**\nToday's analysis is unavailable. No trade ideas this run.`;
}

export function snapshotBanner(symbol: string, spot: number, fetchedAt: string): string {
  const when = fetchedAt.replace('T', ' ').slice(0, 16);
  return `Shared snapshot · ${symbol} spot $${formatDeskPrice(spot)} · ${when} UTC`;
}

export function recentRange(bars: DeskBar[], count = 48): { low: number; high: number } | null {
  const slice = (bars ?? []).slice(-count);
  if (!slice.length) return null;
  return {
    low: Math.min(...slice.map((bar) => bar.low)),
    high: Math.max(...slice.map((bar) => bar.high)),
  };
}

/** Dollar amounts and "at/near/price/spot" figures. Ignores bare indicator readings. */
export function extractPriceMentions(text: string): number[] {
  if (!text) return [];
  const found: number[] = [];
  const dollar = /\$(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g;
  for (const match of text.matchAll(dollar)) {
    const value = parseFloat(match[1].replace(/,/g, ''));
    if (value > 0) found.push(value);
  }
  const contextual = /(?:\bat|\bnear|\bprice|\bspot|\btrading)\s+\$?(\d+(?:\.\d+)?)/gi;
  for (const match of text.matchAll(contextual)) {
    const value = parseFloat(match[1]);
    if (value > 0) found.push(value);
  }
  return found;
}

/**
 * True when every quoted price sits in the same regime as the snapshot.
 * Text with no prices is kept. A spot from a different regime (0.78 vs 1.28) is rejected.
 */
export function narrativeAgreesWithSpot(
  text: string,
  spot: number,
  range?: { low: number; high: number } | null,
): boolean {
  const nums = extractPriceMentions(text);
  if (!nums.length || !(spot > 0)) return true;
  const low = Math.min(range?.low ?? spot, spot);
  const high = Math.max(range?.high ?? spot, spot);
  const bandLow = low * 0.8;
  const bandHigh = high * 1.2;
  return nums.every((value) => value >= bandLow && value <= bandHigh);
}

export type DeskSessionWindow = {
  id: 'asia' | 'london' | 'new_york';
  label: string;
  start: Date;
  end: Date;
};

/** Last fully closed Asia / London / New York window at `now` (UTC schedule). */
export function previousCompletedSession(now: Date): DeskSessionWindow {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const windows: DeskSessionWindow[] = [];
  for (let delta = -2; delta <= 1; delta++) {
    const base = new Date(day + delta * 86400000);
    const y = base.getUTCFullYear();
    const m = base.getUTCMonth();
    const d = base.getUTCDate();
    const at = (year: number, month: number, date: number, hour: number) =>
      new Date(Date.UTC(year, month, date, hour, 0, 0, 0));
    windows.push(
      { id: 'london', label: 'London', start: at(y, m, d, 6), end: at(y, m, d, 13) },
      { id: 'new_york', label: 'New York', start: at(y, m, d, 13), end: at(y, m, d, 23) },
      { id: 'asia', label: 'Asia', start: at(y, m, d - 1, 23), end: at(y, m, d, 6) },
    );
  }
  const done = windows.filter((window) => window.end.getTime() <= now.getTime());
  done.sort((a, b) => b.end.getTime() - a.end.getTime());
  return done[0];
}

export function sessionOhlc(
  bars: DeskBar[],
  start: Date,
  end: Date,
): { open: number; high: number; low: number; close: number; bars: number } | null {
  const lo = start.getTime() / 1000;
  const hi = end.getTime() / 1000;
  const inside = (bars ?? []).filter((bar) => bar.time >= lo && bar.time < hi);
  if (!inside.length) return null;
  return {
    open: inside[0].open,
    high: Math.max(...inside.map((bar) => bar.high)),
    low: Math.min(...inside.map((bar) => bar.low)),
    close: inside[inside.length - 1].close,
    bars: inside.length,
  };
}

function fmtWhen(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function structureBlurb(timeframe: string, bars: DeskBar[], spot: number): string {
  if (!bars?.length) return `${timeframe.toUpperCase()}: no candles in this snapshot.`;
  const recent = bars.slice(-20);
  const high = Math.max(...recent.map((bar) => bar.high));
  const low = Math.min(...recent.map((bar) => bar.low));
  const swings = collectStructureLevels(bars, timeframe, 3).slice(-8);
  const highs = swings.filter((level) => level.kind === 'high').map((level) => formatDeskPrice(level.price));
  const lows = swings.filter((level) => level.kind === 'low').map((level) => formatDeskPrice(level.price));
  return `${timeframe.toUpperCase()} from this snapshot (spot $${formatDeskPrice(spot)}): last-20 range $${formatDeskPrice(low)}–$${formatDeskPrice(high)}. Swing highs ${highs.join(', ') || 'none'}. Swing lows ${lows.join(', ') || 'none'}.`;
}

function agreedText(
  text: string | undefined,
  spot: number,
  range: { low: number; high: number } | null,
): string | null {
  if (!text?.trim()) return null;
  if (!narrativeAgreesWithSpot(text, spot, range)) return null;
  return text.trim();
}

export function buildDeepDiveEmbed(input: {
  symbol: string;
  spot: number;
  fetchedAt: string;
  atr1h: number;
  higherTimeframe: string;
  lowerTimeframe: string;
  higherBars: DeskBar[];
  lowerBars: DeskBar[];
  summary: string;
  higher?: DeskSection | null;
  lower?: DeskSection | null;
  macro?: DeskSection | null;
  macroLevels?: string[];
  watchLevels?: string[];
  modeLabel: string;
  horizonLabel: string;
}): DiscordEmbed {
  const range = recentRange(input.lowerBars.length ? input.lowerBars : input.higherBars);
  const banner = snapshotBanner(input.symbol, input.spot, input.fetchedAt);
  const summaryAgrees = narrativeAgreesWithSpot(input.summary || '', input.spot, range);
  const description = summaryAgrees && input.summary?.trim()
    ? `${banner}\n\n${input.summary.trim()}`
    : [
      banner,
      'Model text omitted because it quoted a price that is not on this snapshot.',
      structureBlurb(input.higherTimeframe, input.higherBars, input.spot),
      structureBlurb(input.lowerTimeframe, input.lowerBars, input.spot),
      `1h ATR $${formatDeskPrice(input.atr1h)}.`,
    ].join('\n\n');

  const fields: NonNullable<DiscordEmbed['fields']> = [{
    name: 'Shared snapshot',
    value: `Spot $${formatDeskPrice(input.spot)}\n1h ATR $${formatDeskPrice(input.atr1h)}`,
    inline: false,
  }];
  const higherText = agreedText(input.higher?.summary, input.spot, range)
    ?? structureBlurb(input.higherTimeframe, input.higherBars, input.spot);
  const lowerText = agreedText(input.lower?.summary, input.spot, range)
    ?? structureBlurb(input.lowerTimeframe, input.lowerBars, input.spot);
  fields.push({
    name: `${input.higherTimeframe.toUpperCase()} · ${input.higher?.bias || '—'}`,
    value: higherText,
    inline: false,
  });
  fields.push({
    name: `${input.lowerTimeframe.toUpperCase()} · ${input.lower?.bias || '—'}`,
    value: lowerText,
    inline: false,
  });
  const macroText = agreedText(input.macro?.summary, input.spot, range);
  const macroLevels = (input.macroLevels ?? []).filter((level) => narrativeAgreesWithSpot(level, input.spot, range));
  if (macroText || macroLevels.length) {
    fields.push({
      name: `Weekly / monthly · ${input.macro?.bias || 'only if nearby'}`,
      value: [macroText, macroLevels.length ? macroLevels.map((level) => `• ${level}`).join('\n') : null]
        .filter(Boolean)
        .join('\n'),
      inline: false,
    });
  }
  const watch = (input.watchLevels ?? []).filter((level) => narrativeAgreesWithSpot(level, input.spot, range));
  if (watch.length) {
    fields.push({
      name: 'Key zones to watch',
      value: watch.map((level) => `• ${level}`).join('\n'),
      inline: false,
    });
  }

  return {
    title: `① Deep-dive · ${input.symbol}`,
    description,
    color: 0xa855f7,
    fields,
    footer: { text: `${input.modeLabel} · ${input.horizonLabel} · ${TECHNICAL_SCENARIO_DISCLAIMER}` },
    timestamp: input.fetchedAt,
  };
}

export function buildCrossTimeframeEmbed(input: {
  symbol: string;
  spot: number;
  fetchedAt: string;
  higherTimeframe: string;
  lowerTimeframe: string;
  higherBars: DeskBar[];
  lowerBars: DeskBar[];
  insights?: { overallSummary?: string; [key: string]: any } | null;
}): DiscordEmbed {
  const range = recentRange(input.lowerBars.length ? input.lowerBars : input.higherBars);
  const banner = snapshotBanner(input.symbol, input.spot, input.fetchedAt);
  const higher = input.insights?.[input.higherTimeframe] as DeskSection | undefined;
  const lower = input.insights?.[input.lowerTimeframe] as DeskSection | undefined;
  const lines = [
    banner,
    structureBlurb(input.higherTimeframe, input.higherBars, input.spot),
    structureBlurb(input.lowerTimeframe, input.lowerBars, input.spot),
  ];
  const commentary = [
    agreedText(input.insights?.overallSummary, input.spot, range),
    agreedText(higher?.summary, input.spot, range),
    agreedText(lower?.summary, input.spot, range),
  ].filter(Boolean);
  if (commentary.length) lines.push(commentary.join('\n\n'));

  const fields: NonNullable<DiscordEmbed['fields']> = [{
    name: 'Shared snapshot',
    value: `Spot $${formatDeskPrice(input.spot)}`,
    inline: false,
  }];
  if (higher?.bias || higher?.summary) {
    const value = agreedText(higher.summary, input.spot, range);
    if (value) {
      fields.push({ name: `${input.higherTimeframe.toUpperCase()} · ${higher.bias || '—'}`, value, inline: false });
    }
  }
  if (lower?.bias || lower?.summary) {
    const value = agreedText(lower.summary, input.spot, range);
    if (value) {
      fields.push({ name: `${input.lowerTimeframe.toUpperCase()} · ${lower.bias || '—'}`, value, inline: false });
    }
  }

  return {
    title: '③ Cross-timeframe (session board)',
    description: lines.join('\n\n'),
    color: 0xa78bfa,
    fields,
    footer: { text: `Same candle snapshot · ${TECHNICAL_SCENARIO_DISCLAIMER}` },
  };
}

export function buildPreviousSessionEmbed(input: {
  symbol: string;
  spot: number;
  fetchedAt: string;
  sessionBars: DeskBar[];
  now?: Date;
}): DiscordEmbed {
  const now = input.now ?? new Date(input.fetchedAt);
  const session = previousCompletedSession(now);
  const ohlc = sessionOhlc(input.sessionBars, session.start, session.end);
  const banner = snapshotBanner(input.symbol, input.spot, input.fetchedAt);
  const description = !ohlc
    ? `${banner}\n\n${session.label} session (${fmtWhen(session.start)} → ${fmtWhen(session.end)}) has no candles in this snapshot.`
    : [
      banner,
      `${session.label} session ${fmtWhen(session.start)} → ${fmtWhen(session.end)} (${ohlc.bars} candles).`,
      `Open $${formatDeskPrice(ohlc.open)} · High $${formatDeskPrice(ohlc.high)} · Low $${formatDeskPrice(ohlc.low)} · Close $${formatDeskPrice(ohlc.close)}.`,
      `Range $${formatDeskPrice(ohlc.high - ohlc.low)}. Spot is ${ohlc.high === ohlc.low ? '50' : (((input.spot - ohlc.low) / (ohlc.high - ohlc.low)) * 100).toFixed(0)}% of the way up that range.`,
    ].join('\n');

  return {
    title: `⑤ Previous session · ${session.label}`,
    description,
    color: 0x38bdf8,
    fields: [{
      name: 'Shared snapshot',
      value: `Spot $${formatDeskPrice(input.spot)}`,
      inline: false,
    }],
    footer: { text: 'Session OHLC from the shared candle snapshot' },
  };
}

export function buildDeskContent(input: {
  symbol: string;
  spot: number;
  fetchedAt: string;
  higherTimeframe: string;
  lowerTimeframe: string;
  modeLabel: string;
  horizonLabel: string;
  expectedHold: string;
  tradeableCount: number;
  watchOnly: boolean;
  minRiskReward: number;
  trackerNote?: string | null;
}): string {
  const banner = snapshotBanner(input.symbol, input.spot, input.fetchedAt);
  const setupLine = input.tradeableCount
    ? `${input.tradeableCount} priced setup${input.tradeableCount === 1 ? '' : 's'} below.`
    : input.watchOnly
      ? `No priced setup this run — best candidate is below the ${input.minRiskReward}R gate (shown, not a trade).`
      : 'No priced setup this run — no swing stop and opposing level cleared the structure rules.';
  const note = input.trackerNote ? `\n${input.trackerNote}` : '';
  return (
    `**${input.symbol} · Pre-London open** (${input.higherTimeframe}/${input.lowerTimeframe})\n` +
    `${banner}\n` +
    `Mode: **${input.modeLabel}** · Length: **${input.horizonLabel}** (~${input.expectedHold})\n` +
    `${setupLine}` +
    note +
    `\n\n⚠️ **Not financial advice.** Educational / informational only. Always review the chart and structure yourself before acting — make your own judgement.`
  );
}

export function assembleDeskEmbeds(input: {
  symbol: string;
  spot: number;
  fetchedAt: string;
  atr1h: number;
  higherTimeframe: string;
  lowerTimeframe: string;
  higherBars: DeskBar[];
  lowerBars: DeskBar[];
  sessionBars: DeskBar[];
  now?: Date;
  summary: string;
  higher?: DeskSection | null;
  lower?: DeskSection | null;
  macro?: DeskSection | null;
  macroLevels?: string[];
  watchLevels?: string[];
  modeLabel: string;
  horizonLabel: string;
  trades: DiscordTrade[];
  minRiskReward: number;
  generalInsights?: { overallSummary?: string; [key: string]: any } | null;
  openBook?: DiscordEmbed | null;
}): DiscordEmbed[] {
  const banner = snapshotBanner(input.symbol, input.spot, input.fetchedAt);
  const embeds: DiscordEmbed[] = [
    buildDeepDiveEmbed(input),
  ];
  const tradeList = tradeEmbeds(input.symbol, input.trades, {
    banner,
    minRiskReward: input.minRiskReward,
  }).map((embed) => ({
    ...embed,
    title: embed.title?.startsWith('② ') ? embed.title : `② ${embed.title || 'Trade setup'}`,
  }));
  if (tradeList.length) {
    embeds.push(...tradeList);
  } else {
    embeds.push({
      title: '② Trade setups',
      description: `${banner}\n\nNo priced setup with a swing stop and an opposing target on this snapshot. Nothing is shown as a trade.`,
      color: 0x64748b,
      fields: [{ name: 'Shared snapshot', value: `Spot $${formatDeskPrice(input.spot)}`, inline: false }],
    });
  }
  embeds.push(buildCrossTimeframeEmbed({
    symbol: input.symbol,
    spot: input.spot,
    fetchedAt: input.fetchedAt,
    higherTimeframe: input.higherTimeframe,
    lowerTimeframe: input.lowerTimeframe,
    higherBars: input.higherBars,
    lowerBars: input.lowerBars,
    insights: input.generalInsights,
  }));
  if (input.openBook) embeds.push(input.openBook);
  embeds.push(buildPreviousSessionEmbed({
    symbol: input.symbol,
    spot: input.spot,
    fetchedAt: input.fetchedAt,
    sessionBars: input.sessionBars,
    now: input.now,
  }));
  embeds.push({
    title: 'Disclaimer',
    description:
      `${TECHNICAL_SCENARIO_DISCLAIMER} ` +
      'Scenarios are AI-generated general technical analysis for education and discussion only; ' +
      'review the chart and structure independently. BearTec is not responsible for trading losses.',
    color: 0x64748b,
  });
  return embeds;
}
