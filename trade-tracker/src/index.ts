// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { getPool, migrate, closePool } from './db.js';
import { createServer } from './server.js';
import { listTrades, processAllActive, postWeeklyReport } from './store.js';
import { fetchPrices } from './prices.js';
import { resolveWebhookForSymbol } from './discord.js';

const PORT = Number(process.env.PORT || 3101);
const POLL_MS = Number(process.env.POLL_INTERVAL_MS || 15_000);
const WEEKLY_DOW = Number(process.env.WEEKLY_DOW ?? 0); // 0 = Sunday
const WEEKLY_HOUR_UTC = Number(process.env.WEEKLY_HOUR_UTC ?? 18);

async function pollOnce(pool: ReturnType<typeof getPool>) {
  // Fallback URL; per-trade channel resolved inside notifyEvent by symbol
  const webhook =
    resolveWebhookForSymbol('BTCUSDT') || process.env.DISCORD_WEBHOOK_URL || undefined;
  const active = await listTrades(pool, { activeOnly: true, limit: 500 });
  const symbols = [...new Set(['XRPUSDT', ...active.map((r) => String(r.symbol))])];
  const prices = await fetchPrices(symbols);
  const map = new Map(prices.map((p) => [p.symbol, p.price]));
  const extremes = new Map(
    prices.map((p) => [p.symbol, { high: p.high, low: p.low }] as const),
  );
  let result = { checked: 0, events: 0 };
  if (active.length) {
    result = await processAllActive(pool, map, webhook, extremes);
  } else {
    try {
      const { markPaperToMarket } = await import('./paper.js');
      await markPaperToMarket(pool, map);
    } catch {
      /* ignore */
    }
  }
  return result;
}

function msUntilNextWeekly(): number {
  const now = new Date();
  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    WEEKLY_HOUR_UTC,
    0,
    0,
    0,
  ));
  // advance to target DOW
  while (next.getUTCDay() !== WEEKLY_DOW || next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime() - now.getTime();
}

let lastWeeklyKey = '';

async function maybeWeekly(pool: ReturnType<typeof getPool>) {
  const now = new Date();
  if (now.getUTCDay() !== WEEKLY_DOW) return;
  if (now.getUTCHours() !== WEEKLY_HOUR_UTC) return;
  const key = now.toISOString().slice(0, 13); // yyyy-mm-ddThh
  if (key === lastWeeklyKey) return;
  lastWeeklyKey = key;
  console.log('[weekly] posting Sunday report…');
  await postWeeklyReport(pool);
}

async function main() {
  console.log('[tracker] starting…');
  const pool = getPool();
  await migrate();

  const server = createServer(pool);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[tracker] HTTP on :${PORT}`);
  });

  // Blofin boot summary (never print secrets)
  try {
    const { loadBlofinConfig } = await import('./blofin.js');
    const b = loadBlofinConfig();
    console.log(
      `[blofin] configured=${b.configured} live=${b.live} marginFraction=${b.marginFraction} fallbackMarginUsdt=${b.defaultMarginUsdt} lev=${b.maxLeverage} map=${JSON.stringify(b.symbolMap)}`,
    );
    if (b.configured && !b.live) {
      console.log('[blofin] BLOFIN_LIVE=0 → dry-run only (no real orders). Set BLOFIN_LIVE=1 to go live.');
    }
    if (b.configured && b.live) {
      console.log(`[blofin] LIVE — sizing ${(b.marginFraction * 100).toFixed(0)}% of available margin × ${b.maxLeverage}x`);
    }
  } catch (err: unknown) {
    console.warn('[blofin] config load failed', err);
  }

  // Standalone LTF scalp desk(s) — multi-bot via DESK_BOTS
  try {
    const { loadDeskBots } = await import('./desk/analyst.js');
    const { startDeskScheduler } = await import('./desk/scheduler.js');
    const bots = loadDeskBots();
    console.log(
      `[desk] enabled=${bots[0]?.enabled ?? false} bots=${bots.length} hasXaiKey=${Boolean(bots[0]?.apiKey)} → ${bots
        .map((b) => `${b.id}:${b.symbols.join('+')}:${b.htf}/${b.ltf}@${b.intervalMs}ms`)
        .join(' | ')}`,
    );
    startDeskScheduler(pool);
  } catch (err: unknown) {
    console.warn('[desk] failed to start scheduler', err);
  }

  try {
    const { startStructureEngine } = await import('./desk/smc/engine.js');
    startStructureEngine(pool);
  } catch (err: unknown) {
    console.warn('[smc] failed to start structure engine', err);
  }

  try {
    const { ensurePaperAccount, loadPaperConfig } = await import('./paper.js');
    const acct = await ensurePaperAccount(pool);
    const pc = loadPaperConfig();
    console.log(
      `[paper] $${acct.starting} risk=${(acct.riskPct * 100).toFixed(2)}% lev≤${acct.maxLeverage}x margin≤${(acct.maxMarginFrac * 100).toFixed(0)}% equity=$${acct.equity.toFixed(2)}`,
    );
    console.log(`[paper] sources=${pc.sources.join(',')}`);
  } catch (err: unknown) {
    console.warn('[paper] failed to init account', err);
  }

  console.log(`[tracker] poll every ${POLL_MS}ms; weekly DOW=${WEEKLY_DOW} hourUTC=${WEEKLY_HOUR_UTC}`);
  console.log(`[tracker] next weekly in ~${Math.round(msUntilNextWeekly() / 3600000)}h`);
  console.log(`[tracker] dashboard http://0.0.0.0:${PORT}/`);

  let pollN = 0;
  const tick = async () => {
    try {
      const r = await pollOnce(pool);
      pollN += 1;
      // Always log events; heartbeat every ~2 min so silent misses are visible
      if (r.events > 0 || pollN % Math.max(1, Math.round(120_000 / POLL_MS)) === 0) {
        console.log(`[poll] checked=${r.checked} events=${r.events}`);
      }
      await maybeWeekly(pool);
    } catch (err: any) {
      console.error('[poll] error', err?.message || err);
    }
  };

  await tick();
  const interval = setInterval(tick, POLL_MS);

  const shutdown = async (sig: string) => {
    console.log(`[tracker] ${sig} shutting down`);
    clearInterval(interval);
    try {
      const { stopDeskScheduler } = await import('./desk/scheduler.js');
      stopDeskScheduler();
    } catch {
      /* ignore */
    }
    try {
      const { stopStructureEngine } = await import('./desk/smc/engine.js');
      stopStructureEngine();
    } catch {
      /* ignore */
    }
    server.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[tracker] fatal', err);
  process.exit(1);
});
