// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Fixture desk posts for review. No network, no webhook.
 */
import { chunkDiscordMessages, embedTextLength, type DiscordMessageChunk } from './discordWebhook.js';
import { assembleDeskEmbeds, buildDeskContent } from './deskSnapshot.js';
import { finalizeDeskTrades, type DeskBar } from './deskStructureSetups.js';

function bar(time: number, close: number, high: number, low: number): DeskBar {
  return { time, open: close, high, low, close, volume: 1 };
}

/** Hourly series with explicit swing wicks. `anchor` is the unix time of bar 0. */
function hourly(anchor: number, spec: Array<[number, number, number]>): DeskBar[] {
  return spec.map(([close, high, low], index) => bar(anchor + index * 3600, close, high, low));
}

function render(symbol: string, chunks: DiscordMessageChunk[]): string {
  const lines = [`=== ${symbol} dry run (${chunks.length} message${chunks.length === 1 ? '' : 's'}, no webhook) ===`];
  chunks.forEach((chunk, index) => {
    const embedChars = chunk.embeds.reduce((sum, embed) => sum + embedTextLength(embed), 0);
    lines.push(`--- message ${index + 1}/${chunks.length} · ${chunk.label}`);
    lines.push(`content chars: ${(chunk.content ?? '').length} · embed chars: ${embedChars} · embeds: ${chunk.embeds.length}`);
    if (chunk.content) lines.push(chunk.content);
    for (const embed of chunk.embeds) {
      lines.push(`EMBED ${embed.title ?? '(untitled)'}`);
      if (embed.description) lines.push(embed.description);
      for (const field of embed.fields ?? []) {
        lines.push(`  ${field.name}: ${field.value}`);
      }
    }
  });
  return lines.join('\n');
}

const XRP_ANCHOR = Date.UTC(2026, 11, 5, 0, 0, 0) / 1000;

function xrpBars(): DeskBar[] {
  // Lookback 2. Swings: low 1.10 (idx 2), low 1.20 (idx 5), high 1.31 (idx 8), high 1.45 (idx 11).
  // Spot close 1.284. Previous completed session at 05:45 UTC 7 Dec is NY 6 Dec 13:00–23:00.
  const flat = (close: number): [number, number, number] => [close, close + 0.004, close - 0.004];
  const spec: Array<[number, number, number]> = [];
  for (let i = 0; i < 62; i++) spec.push(flat(1.26));
  spec[2] = [1.16, 1.18, 1.10];
  spec[5] = [1.24, 1.25, 1.20];
  spec[8] = [1.27, 1.31, 1.255];
  spec[11] = [1.30, 1.45, 1.28];
  // New York 6 Dec is hours 37..46 from 5 Dec 00:00 (13:00 through 22:00).
  for (let i = 37; i <= 46; i++) spec[i] = [1.27, 1.318, 1.241];
  spec[37] = [1.262, 1.28, 1.255];
  spec[46] = [1.284, 1.29, 1.27];
  spec[spec.length - 1] = [1.284, 1.288, 1.28];
  spec[spec.length - 2] = [1.284, 1.287, 1.281];
  spec[spec.length - 3] = [1.283, 1.286, 1.28];
  return hourly(XRP_ANCHOR, spec);
}

const BTC_ANCHOR = Date.UTC(2026, 11, 5, 0, 0, 0) / 1000;

function btcBars(): DeskBar[] {
  const flat = (close: number): [number, number, number] => [close, close + 40, close - 40];
  const spec: Array<[number, number, number]> = [];
  for (let i = 0; i < 62; i++) spec.push(flat(97500));
  spec[2] = [94800, 95200, 94000];
  spec[5] = [96400, 96600, 96000];
  spec[8] = [97200, 97000, 96800];
  spec[11] = [99000, 102000, 98000];
  for (let i = 37; i <= 46; i++) spec[i] = [97400, 98800, 96200];
  spec[37] = [96800, 97200, 96500];
  spec[46] = [97500, 97800, 97100];
  spec[spec.length - 1] = [97500, 97540, 97460];
  spec[spec.length - 2] = [97480, 97520, 97440];
  spec[spec.length - 3] = [97490, 97530, 97450];
  return hourly(BTC_ANCHOR, spec);
}

function longNote(spotText: string): string {
  return Array.from({ length: 8 }, () =>
    `Structure is read from the shared snapshot at spot $${spotText}. Higher-timeframe swings frame the destination and the lower-timeframe swings only time the trigger.`,
  ).join(' ');
}

export function buildSymbolChunks(input: {
  symbol: string;
  bars: DeskBar[];
  fetchedAt: string;
  atr1h: number;
  summary: string;
  generalSummary?: string;
  trackerNote?: string | null;
  higherTimeframe?: string;
  lowerTimeframe?: string;
}): DiscordMessageChunk[] {
  const higherTimeframe = input.higherTimeframe ?? '1d';
  const lowerTimeframe = input.lowerTimeframe ?? '1h';
  const spot = input.bars[input.bars.length - 1].close;
  const finalized = finalizeDeskTrades({
    spot,
    atr1h: input.atr1h,
    bars1h: input.bars,
    barsHigher: input.bars,
    higherTimeframe,
    minRiskReward: 1.5,
    swingLookback: 2,
    modelTrades: input.symbol.startsWith('XRP')
      ? [
        { direction: 'LONG', entry: 1.2, stopLoss: 1.199, targets: [1.31], reasoning: 'Bullish scenario if price tags the 1.20 swing.' },
        { direction: 'LONG', entry: 0.78, stopLoss: 0.76, targets: [0.9], reasoning: 'Stale spot from another regime.' },
      ]
      : [
        { direction: 'LONG', entry: 96000, stopLoss: 95900, targets: [97000], reasoning: 'Bullish scenario if price tags the 96000 swing.' },
      ],
  });
  const tradeableCount = finalized.trades.filter((trade) => trade.tradeable).length;
  const content = buildDeskContent({
    symbol: input.symbol,
    spot,
    fetchedAt: input.fetchedAt,
    higherTimeframe,
    lowerTimeframe,
    modeLabel: 'SMC',
    horizonLabel: 'Swing',
    expectedHold: '2 days – 2 weeks',
    tradeableCount,
    watchOnly: finalized.watchOnly,
    minRiskReward: 1.5,
    trackerNote: input.trackerNote,
  });
  const embeds = assembleDeskEmbeds({
    symbol: input.symbol,
    spot,
    fetchedAt: input.fetchedAt,
    atr1h: input.atr1h,
    higherTimeframe,
    lowerTimeframe,
    higherBars: input.bars,
    lowerBars: input.bars,
    sessionBars: input.bars,
    now: new Date(input.fetchedAt),
    summary: input.summary,
    higher: { bias: 'NEUTRAL', summary: input.summary },
    lower: { bias: 'NEUTRAL', summary: longNote(spot >= 1000 ? spot.toFixed(2) : spot.toFixed(4)) },
    modeLabel: 'SMC',
    horizonLabel: 'Swing',
    trades: finalized.trades,
    minRiskReward: 1.5,
    generalInsights: {
      overallSummary: input.generalSummary,
      [higherTimeframe]: { bias: 'NEUTRAL', summary: input.generalSummary },
      [lowerTimeframe]: { bias: 'NEUTRAL', summary: longNote(spot >= 1000 ? spot.toFixed(2) : spot.toFixed(4)) },
    },
  });
  return chunkDiscordMessages(content, embeds);
}

export function buildDeskDryRun(): { btc: string; xrp: string; btcChunks: DiscordMessageChunk[]; xrpChunks: DiscordMessageChunk[] } {
  const fetchedAt = '2026-12-07T05:45:00.000Z';
  const btcChunks = buildSymbolChunks({
    symbol: 'BTCUSDT',
    bars: btcBars(),
    fetchedAt,
    atr1h: 800,
    summary: `${longNote('97500.00')} Spot $97500.00 is the only price for this run.`,
    generalSummary: 'Cross-timeframe cache: BTC holding $96800-$98800 on the shared snapshot near spot $97500.00.',
  });
  const xrpChunks = buildSymbolChunks({
    symbol: 'XRPUSDT',
    bars: xrpBars(),
    fetchedAt,
    atr1h: 0.04,
    summary: 'Deep-dive used a stale print: XRP at 0.78 and ignored the live book.',
    generalSummary: 'Cross-timeframe cache line: holding $1.27-1.31 inside a $1.20-1.40 range.',
    trackerNote: 'Trade tracker unreachable — open book not loaded.',
  });
  return {
    btc: render('BTCUSDT', btcChunks),
    xrp: render('XRPUSDT', xrpChunks),
    btcChunks,
    xrpChunks,
  };
}
