// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Once-daily pre-London desk: one Grok deep-dive per symbol, then text embeds to Discord.
 * Prefer isolated crons (not one multi-symbol request):
 *   /api/cron/discord-desk-btc  → 05:45 UTC → BTC only → #btc-auto-analysis
 *   /api/cron/discord-desk-xrp  → 05:50 UTC → XRP only → #xrp-auto-analysis
 *
 * Trade ideas come only from Grok 4.7 at full reasoning. There is no cheaper fallback.
 * If that call fails, the desk posts a short unavailable note and no scenarios.
 *
 * Env:
 *   DISCORD_WEBHOOK_URL_BTC / DISCORD_WEBHOOK_URL_XRP — dedicated channels
 *   DISCORD_WEBHOOK_URL — optional fallback
 *   Query ?symbol=BTCUSDT|XRPUSDT forces a single-symbol run
 *   CRON_SECRET / XAI_API_KEY / TRACKER_URL / TRACKER_API_KEY
 *   TRACKER_URL example: https://signet.falcon-fpl.com/tracker
 *   DISCORD_AI_HIGHER_TF / LOWER_TF / MODE / HORIZON / MIN_RR / MIN_CONFLUENCE
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';

import { getPool } from '../_lib/db.js';
import { logAiOutput } from '../_lib/aiOutputLog.js';
import { TECHNICAL_SCENARIO_DISCLAIMER } from '../_lib/scenarioDisclaimer.js';
import { getAiTraderMode } from '../_lib/aiTraderModes.js';
import { getCryptoAiTradeHorizon, encodeCryptoAiPairInterval } from '../_lib/cryptoAiConfig.js';
import { postDiscordWebhook, postDiscordWebhookChunks, type DiscordEmbed } from '../_lib/discordWebhook.js';
import { assembleDeskEmbeds, buildDeskContent, deskUnavailableContent } from '../_lib/deskSnapshot.js';
import { averageTrueRange } from '../_lib/deskStructureSetups.js';
import { fetchTracker, trackerDegradeNote } from '../_lib/deskTracker.js';
import {
  DeskAnalysisUnavailableError,
  fetchDeskTimeframes,
  normalizeBinanceSpotSymbol,
  runSystemDeepDive,
} from '../crypto/order-flow-alerts-multi-tf.js';

export const config = {
  maxDuration: 300,
  memory: 1024,
};

function sectionOf(insights: any, tf: string): { summary?: string; bias?: string; keyLevels?: string[] } | null {
  if (!insights || typeof insights !== 'object') return null;
  const section = insights[tf];
  return section && typeof section === 'object' ? section : null;
}

function overallOf(insights: any): string {
  return typeof insights?.overallSummary === 'string' ? insights.overallSummary : '';
}

function collectLevels(insights: any, frames: string[]): string[] {
  if (!insights) return [];
  const levels: string[] = [];
  for (const key of [...frames, ...Object.keys(insights)]) {
    if (key === 'overallSummary') continue;
    const section = sectionOf(insights, key);
    for (const level of section?.keyLevels || []) {
      if (level && !levels.includes(level)) levels.push(level);
    }
  }
  return levels.slice(0, 6);
}

function normaliseSymbolToken(s: string): string {
  const up = s.trim().toUpperCase();
  if (!up) return '';
  const looksLikeTf =
    /^\d+[MHDW]$/i.test(up) ||
    ['1D', '1H', '15M', '1W', '4H', '5M', '1M'].includes(up);
  return normalizeBinanceSpotSymbol(looksLikeTf ? 'BTCUSDT' : up);
}

/**
 * Resolve desk symbols.
 * Prefer force (query/env single-symbol cron), else DISCORD_DESK_SYMBOLS, else legacy.
 * Split crons pass force="BTCUSDT" / "XRPUSDT" so runs never share a request.
 */
function resolveDeskSymbols(force?: string | string[] | null): string[] {
  const forceRaw = Array.isArray(force)
    ? force.join(',')
    : force != null
      ? String(force)
      : '';
  const multi = (forceRaw || process.env.DISCORD_DESK_SYMBOLS || '').trim();
  if (multi) {
    return Array.from(
      new Set(
        multi
          .split(/[,\s]+/)
          .map((s) => normaliseSymbolToken(s))
          .filter(Boolean),
      ),
    );
  }
  const rawSymbol = (process.env.DISCORD_BTC_SYMBOL || 'BTCUSDT').trim().toUpperCase();
  const looksLikeTimeframe =
    /^\d+[MHDW]$/i.test(rawSymbol) ||
    ['1D', '1H', '15M', '1W', '4H', '5M', '1M'].includes(rawSymbol);
  const symbol = normalizeBinanceSpotSymbol(
    !rawSymbol || looksLikeTimeframe ? 'BTCUSDT' : rawSymbol,
  );
  return [symbol];
}

/** Per-symbol webhook override, else shared DISCORD_WEBHOOK_URL. */
function resolveWebhookForSymbol(symbol: string, fallback: string): string {
  const base = symbol.replace(/USDT$/i, '').toUpperCase();
  const candidates = [
    process.env[`DISCORD_WEBHOOK_URL_${symbol}`],
    process.env[`DISCORD_WEBHOOK_URL_${base}`],
    process.env[`DISCORD_${base}_WEBHOOK_URL`],
  ];
  for (const c of candidates) {
    if (c && String(c).trim()) return String(c).trim();
  }
  return fallback;
}

function trackerHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (process.env.TRACKER_API_KEY) headers['X-Tracker-Key'] = process.env.TRACKER_API_KEY;
  return headers;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const authHeader = req.headers.authorization;
  const expectedCronAuth = process.env.CRON_SECRET
    ? ['Bearer', process.env.CRON_SECRET].join(' ')
    : null;
  if (expectedCronAuth && authHeader !== expectedCronAuth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const defaultWebhookUrl =
    process.env.DISCORD_WEBHOOK_URL ||
    process.env.DISCORD_WEBHOOK_URL_BTC ||
    process.env.DISCORD_WEBHOOK_URL_XRP ||
    '';
  if (!defaultWebhookUrl && !process.env.DISCORD_WEBHOOK_URL_BTC && !process.env.DISCORD_WEBHOOK_URL_XRP) {
    return res.status(503).json({
      error: 'No Discord webhook configured',
      hint:
        'Set DISCORD_WEBHOOK_URL_BTC and DISCORD_WEBHOOK_URL_XRP (or legacy DISCORD_WEBHOOK_URL) in Vercel env.',
    });
  }

  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'XAI_API_KEY is not set' });
  }

  const higherTimeframe = (process.env.DISCORD_AI_HIGHER_TF || '1d').trim().toLowerCase();
  const lowerTimeframe = (process.env.DISCORD_AI_LOWER_TF || '15m').trim().toLowerCase();
  const mode = (process.env.DISCORD_AI_MODE || 'smc').trim().toLowerCase();
  const tradeHorizon = (process.env.DISCORD_AI_HORIZON || 'swing').trim().toLowerCase();
  const minRiskReward = Number(process.env.DISCORD_MIN_RR ?? 1.5);
  const minConfluence = Number(process.env.DISCORD_MIN_CONFLUENCE ?? 3);

  const forceQ = req.query?.symbol ?? req.query?.symbols ?? null;
  const force =
    typeof forceQ === 'string'
      ? forceQ
      : Array.isArray(forceQ)
        ? forceQ.join(',')
        : process.env.DISCORD_DESK_FORCE_SYMBOL || null;
  const symbols = resolveDeskSymbols(force);
  console.log(
    `📡 Pre-London Discord desk symbols=${symbols.join(',')} ${higherTimeframe}/${lowerTimeframe} mode=${mode} horizon=${tradeHorizon}`,
  );

  const results: any[] = [];

  for (const symbol of symbols) {
    const webhookUrl = resolveWebhookForSymbol(symbol, defaultWebhookUrl || '');
    if (!webhookUrl) {
      console.error(`No webhook for ${symbol} — set DISCORD_WEBHOOK_URL_${symbol.replace(/USDT$/i, '')}`);
      results.push({ success: false, symbol, error: `No Discord webhook for ${symbol}` });
      continue;
    }
    console.log(
      `📡 Desk run ${symbol} → webhook ${webhookUrl === defaultWebhookUrl ? 'fallback/shared' : 'dedicated channel'}`,
    );

    try {
      const pool = getPool();
      const pairInterval = encodeCryptoAiPairInterval(higherTimeframe as any, lowerTimeframe as any);
      let generalInsights: any = null;
      try {
        const cached = await pool.query(
          `SELECT ai_narration
           FROM crypto_scan_cache
           WHERE symbol = $1 AND interval = $2 AND mode = 'general'
           LIMIT 1`,
          [symbol, pairInterval],
        );
        const row = cached.rows[0];
        if (row?.ai_narration) {
          const narration = typeof row.ai_narration === 'string'
            ? JSON.parse(row.ai_narration)
            : row.ai_narration;
          generalInsights = narration?.multiTFInsights || null;
        }
      } catch (cacheErr: any) {
        console.warn('General cache lookup skipped:', cacheErr?.message);
      }

      const fetchedAt = new Date().toISOString();
      const barsByTimeframe = await fetchDeskTimeframes(
        symbol,
        [higherTimeframe, lowerTimeframe, '1h'],
        ['1w', '1M'],
      );
      const spot = Number(barsByTimeframe[lowerTimeframe]?.at(-1)?.close);
      if (!(spot > 0)) throw new Error(`No spot price in the shared snapshot for ${symbol}`);
      const atr1h = averageTrueRange(barsByTimeframe['1h']?.length ? barsByTimeframe['1h'] : barsByTimeframe[lowerTimeframe]);

      const trackerUrl = (process.env.TRACKER_URL || '').replace(/\/+$/, '');
      const headers = trackerHeaders();
      const trackerFailures: Array<'book' | 'cancel' | 'register'> = [];
      let openTrades: any[] = [];
      if (trackerUrl) {
        const book = await fetchTracker(
          `${trackerUrl}/api/trades?active=1&symbol=${encodeURIComponent(symbol)}&limit=50`,
          { headers },
        );
        if (book.ok) {
          try {
            const bookJson = JSON.parse(book.body);
            openTrades = Array.isArray(bookJson.trades) ? bookJson.trades : [];
            console.log(`📒 Open book for ${symbol}: ${openTrades.length} active setup(s)`);
          } catch {
            trackerFailures.push('book');
            console.warn('Open book fetch error: invalid JSON');
          }
        } else {
          trackerFailures.push('book');
          console.warn('Open book fetch error:', book.error || book.status);
        }
      }

      let deep: Awaited<ReturnType<typeof runSystemDeepDive>>;
      try {
        deep = await runSystemDeepDive({
          apiKey,
          symbol,
          higherTimeframe,
          lowerTimeframe,
          mode,
          tradeHorizon,
          minRiskReward,
          minConfluence,
          openTrades,
          barsByTimeframe,
          lockedSpot: spot,
        });
      } catch (modelErr: any) {
        if (modelErr instanceof DeskAnalysisUnavailableError || modelErr?.name === 'DeskAnalysisUnavailableError') {
          console.error(`Desk analysis unavailable for ${symbol}:`, modelErr.detail || modelErr.message);
          const note = await postDiscordWebhook({
            webhookUrl,
            content: deskUnavailableContent(symbol),
          });
          results.push({
            success: note.ok,
            symbol,
            analysisUnavailable: true,
            tradeCount: 0,
            error: note.ok ? undefined : 'Could not post analysis-unavailable note',
          });
          continue;
        }
        throw modelErr;
      }

      let trackerReview: { cancelled: number; kept: number; reviews: any[]; error?: string } = {
        cancelled: 0,
        kept: 0,
        reviews: deep.openTradeReviews || [],
      };
      if (trackerUrl && Array.isArray(deep.openTradeReviews) && deep.openTradeReviews.length) {
        const toCancel = deep.openTradeReviews.filter((review: any) => review.action === 'cancel');
        trackerReview.kept = deep.openTradeReviews.filter((review: any) => review.action === 'keep').length;
        if (toCancel.length) {
          const cancel = await fetchTracker(`${trackerUrl}/api/trades/cancel`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              ids: toCancel.map((review: any) => review.id),
              reason: toCancel
                .map((review: any) => `${String(review.id).slice(0, 8)}: ${review.reason || 'desk cancel'}`)
                .join(' | ')
                .slice(0, 500),
            }),
          });
          if (!cancel.ok) {
            trackerFailures.push('cancel');
            trackerReview.error = cancel.error || `HTTP ${cancel.status}`;
            console.error('Cancel open trades failed:', trackerReview.error);
          } else {
            let parsed: any = {};
            try { parsed = JSON.parse(cancel.body); } catch { /* ignore */ }
            trackerReview.cancelled = parsed.cancelled ?? toCancel.length;
            console.log(`🗑️ Cancelled ${trackerReview.cancelled} stale setup(s) from open book`);
          }
        }
      }

      const modeMeta = getAiTraderMode(deep.modeId);
      const horizonMeta = getCryptoAiTradeHorizon(deep.tradeHorizon);
      const htf = deep.higherTimeframe;
      const ltf = deep.lowerTimeframe;
      const deepInsights = deep.multiTFInsights;
      const tradeableTrades = (deep.bestTrades || []).filter((trade: any) => trade.tradeable !== false);
      const trackerNote = trackerDegradeNote(trackerFailures.filter((item) => item !== 'register'));
      const content = `${buildDeskContent({
        symbol,
        spot,
        fetchedAt,
        higherTimeframe: htf,
        lowerTimeframe: ltf,
        modeLabel: modeMeta.label,
        horizonLabel: horizonMeta.label,
        expectedHold: horizonMeta.expectedHold,
        tradeableCount: tradeableTrades.length,
        watchOnly: Boolean(deep.gatesRelaxed) && tradeableTrades.length === 0,
        minRiskReward,
        trackerNote,
      })}\n${TECHNICAL_SCENARIO_DISCLAIMER}`;

      let openBook: DiscordEmbed | null = null;
      if (openTrades.length && Array.isArray(deep.openTradeReviews) && deep.openTradeReviews.length) {
        const keepLines = deep.openTradeReviews
          .filter((review: any) => review.action === 'keep')
          .map((review: any) => {
            const trade = openTrades.find((item) => String(item.id) === String(review.id));
            return `• KEEP ${trade ? `${trade.direction} @ ${trade.entry}` : String(review.id).slice(0, 8)} — ${review.reason || 'still valid'}`;
          });
        const cancelLines = deep.openTradeReviews
          .filter((review: any) => review.action === 'cancel')
          .map((review: any) => {
            const trade = openTrades.find((item) => String(item.id) === String(review.id));
            return `• CANCEL ${trade ? `${trade.direction} @ ${trade.entry}` : String(review.id).slice(0, 8)} — ${review.reason || 'stale'}`;
          });
        openBook = {
          title: '④ Open-book review (prior ideas)',
          description: [
            cancelLines.length ? cancelLines.join('\n') : '• No cancels',
            keepLines.length ? keepLines.join('\n') : '• Nothing kept (empty book or all cancelled)',
          ].join('\n'),
          color: 0xf59e0b,
          footer: { text: `Cancelled ${trackerReview.cancelled} · Kept ${trackerReview.kept}` },
        };
      }

      const embeds = assembleDeskEmbeds({
        symbol,
        spot,
        fetchedAt,
        atr1h,
        higherTimeframe: htf,
        lowerTimeframe: ltf,
        higherBars: barsByTimeframe[htf] || [],
        lowerBars: barsByTimeframe[ltf] || [],
        sessionBars: barsByTimeframe['15m']?.length ? barsByTimeframe['15m'] : (barsByTimeframe['1h'] || barsByTimeframe[ltf] || []),
        now: new Date(fetchedAt),
        summary: overallOf(deepInsights),
        higher: sectionOf(deepInsights, htf),
        lower: sectionOf(deepInsights, ltf),
        macro: sectionOf(deepInsights, 'macro'),
        macroLevels: [
          ...(deep.macroLevels || []),
          ...((sectionOf(deepInsights, 'macro')?.keyLevels || []).filter(Boolean)),
        ],
        watchLevels: collectLevels(deepInsights, [ltf, htf, 'macro']),
        modeLabel: modeMeta.label,
        horizonLabel: horizonMeta.label,
        trades: deep.bestTrades || [],
        minRiskReward,
        generalInsights,
        openBook,
      });

      const discord = await postDiscordWebhookChunks({ webhookUrl, content, embeds });
      void logAiOutput(pool, {
        userId: null,
        symbol,
        timeframe: `${htf}/${ltf}`,
        mode: modeMeta.id,
        analysisType: 'discord-desk',
        channel: 'discord',
        output: {
          content,
          embeds,
          multiTFInsights: deep.multiTFInsights ?? null,
          bestTrades: deep.bestTrades ?? [],
          discordChunks: discord.chunks,
        },
      });

      let tracker: { ok: boolean; registered?: number; cancelled?: number; kept?: number; error?: string } = {
        ok: false,
        cancelled: trackerReview.cancelled,
        kept: trackerReview.kept,
      };
      if (trackerUrl && tradeableTrades.length && discord.anyOk) {
        const registered = await fetchTracker(`${trackerUrl}/api/trades`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            source: 'discord_desk',
            userId: process.env.TRACKER_DESK_USER_ID || 'discord-desk',
            trades: tradeableTrades.map((trade: any) => ({
              symbol,
              direction: String(trade.direction || '').toUpperCase(),
              grade: trade.grade || 'B',
              entry: trade.entry,
              stopLoss: trade.stopLoss,
              targets: trade.targets,
              entryConfirmType: trade.entryConfirmType ?? 'reclaim',
              entryConfirmLevel: trade.entryConfirmLevel ?? trade.entry ?? null,
              entryConfirmRationale: trade.entryConfirmRationale ?? null,
              stopLiftTrigger: trade.stopLiftTrigger ?? null,
              stopLiftTo: trade.stopLiftTo ?? null,
              stopLiftRationale: trade.stopLiftRationale ?? null,
              confluenceSignals: trade.confluenceSignals || [],
              reasoning: trade.reasoning || trade.triggerZone || null,
              riskRewardRatio: trade.riskRewardRatio,
              meta: {
                mode: deep.modeId,
                tradeHorizon: deep.tradeHorizon,
                higherTimeframe: deep.higherTimeframe,
                lowerTimeframe: deep.lowerTimeframe,
                from: 'discord-btc-pre-london',
                setupStatus: trade.setupStatus ?? null,
              },
            })),
          }),
        });
        if (!registered.ok) {
          trackerFailures.push('register');
          tracker = { ...tracker, ok: false, error: registered.error || `HTTP ${registered.status}` };
          console.error('Trade tracker register error:', tracker.error);
          const followUp = await postDiscordWebhookChunks({
            webhookUrl,
            content: trackerDegradeNote(['register']) || 'Trade tracker unreachable — new setups not registered.',
          });
          if (!followUp.anyOk) {
            console.error('Discord chunk follow-up (tracker note) failed');
          }
        } else {
          let parsed: any = {};
          try { parsed = JSON.parse(registered.body); } catch { /* ignore */ }
          tracker = { ...tracker, ok: true, registered: parsed.count ?? tradeableTrades.length };
          console.log(`📍 Registered ${tracker.registered} setup(s) with trade tracker`);
        }
      } else if (trackerUrl) {
        tracker = { ...tracker, ok: !trackerFailures.includes('book') && !trackerFailures.includes('cancel'), registered: 0 };
      }
      if (trackerReview.error && !tracker.error) tracker.error = trackerReview.error;

      if (!discord.anyOk) {
        console.error(`${symbol} Discord webhook failed:`, discord.chunks.map((chunk) => `${chunk.label} ${chunk.status}`).join('; '));
        results.push({
          success: false,
          symbol,
          error: 'Discord webhook failed',
          failedChunks: discord.chunks.filter((chunk) => !chunk.ok).map((chunk) => chunk.label),
          analysisOk: true,
          tradeCount: tradeableTrades.length,
          tracker,
        });
        continue;
      }

      results.push({
        success: true,
        symbol,
        spot,
        higherTimeframe: deep.higherTimeframe,
        lowerTimeframe: deep.lowerTimeframe,
        mode: deep.modeId,
        tradeHorizon: deep.tradeHorizon,
        tradeCount: tradeableTrades.length,
        watchOnly: Boolean(deep.gatesRelaxed) && tradeableTrades.length === 0,
        gatesRelaxed: deep.gatesRelaxed || false,
        rawTradeCount: deep.rawTradeCount ?? 0,
        estimatedCost: deep.estimatedCost,
        tokens: deep.tokens,
        discordPartial: !discord.ok,
        discordChunks: discord.chunks.map((chunk) => ({ label: chunk.label, ok: chunk.ok, status: chunk.status })),
        generalCache: Boolean(generalInsights),
        openBook: openTrades.length,
        trackerReview,
        tracker,
        trackerNote,
      });
    } catch (error: any) {
      console.error(`Pre-London Discord desk failed for ${symbol}:`, error);
      try {
        if (webhookUrl) {
          await postDiscordWebhook({
            webhookUrl,
            content: `⚠️ **${symbol} pre-London desk failed:** ${error?.message || 'unknown error'}`,
          });
        }
      } catch {
        // ignore
      }
      results.push({
        success: false,
        symbol,
        error: error?.message || 'Pre-London desk failed',
      });
    }
  }

  const allOk = results.length > 0 && results.every((result) => result.success);
  const anyOk = results.some((result) => result.success);
  return res.status(allOk ? 200 : anyOk ? 207 : 500).json({
    success: allOk,
    symbols,
    results,
  });
}
