import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  DISCORD_LIMITS,
  chunkDiscordMessages,
  embedTextLength,
  postDiscordWebhookChunks,
  type DiscordEmbed,
} from '../discordWebhook';
import { DESK_GROK_MODEL, DESK_GROK_REASONING_EFFORT } from '../deepDiveModel';
import { buildDeskDryRun } from '../deskDryRun';
import {
  deskUnavailableContent,
  narrativeAgreesWithSpot,
  previousCompletedSession,
} from '../deskSnapshot';
import {
  buildSetupAtEntry,
  finalizeDeskTrades,
  inferTick,
  type DeskBar,
  type StructureLevel,
} from '../deskStructureSetups';
import { fetchTracker, trackerDegradeNote } from '../deskTracker';

const root = path.resolve(__dirname, '../../..');

function level(price: number, kind: 'high' | 'low'): StructureLevel {
  return { price, kind, time: price, source: '1h swing' };
}

function flatBars(close: number, count = 40): DeskBar[] {
  return Array.from({ length: count }, (_, index) => ({
    time: 1_700_000_000 + index * 3600,
    open: close,
    high: close + 0.01,
    low: close - 0.01,
    close,
    volume: 1,
  }));
}

describe('discord embed chunks', () => {
  it('keeps every message inside Discord limits', () => {
    const embeds: DiscordEmbed[] = [
      {
        title: '① Deep-dive · XRPUSDT',
        description: 'A'.repeat(5000),
        fields: Array.from({ length: 8 }, (_, index) => ({
          name: `Field ${index}`,
          value: 'B'.repeat(2000),
        })),
        footer: { text: 'C'.repeat(3000) },
      },
      {
        title: '③ Cross-timeframe',
        description: 'D'.repeat(3000),
        fields: [{ name: 'Snapshot', value: 'E'.repeat(1500) }],
      },
    ];
    const chunks = chunkDiscordMessages('F'.repeat(3500), embeds);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect((chunk.content ?? '').length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
      expect(chunk.embeds.length).toBeLessThanOrEqual(DISCORD_LIMITS.embedsPerMessage);
      expect(chunk.embeds.reduce((sum, embed) => sum + embedTextLength(embed), 0)).toBeLessThanOrEqual(DISCORD_LIMITS.embedChars);
      for (const embed of chunk.embeds) {
        expect((embed.title ?? '').length).toBeLessThanOrEqual(DISCORD_LIMITS.title);
        expect((embed.description ?? '').length).toBeLessThanOrEqual(DISCORD_LIMITS.description);
        expect((embed.footer?.text ?? '').length).toBeLessThanOrEqual(DISCORD_LIMITS.footer);
        expect(embed.fields?.length ?? 0).toBeLessThanOrEqual(DISCORD_LIMITS.fields);
        for (const field of embed.fields ?? []) {
          expect(field.name.length).toBeLessThanOrEqual(DISCORD_LIMITS.fieldName);
          expect(field.value.length).toBeLessThanOrEqual(DISCORD_LIMITS.fieldValue);
        }
      }
    }
  });

  it('logs the failed chunk and still returns the ones that posted', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const post = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 204, body: '' })
      .mockResolvedValueOnce({ ok: false, status: 400, body: 'Embed size exceeds maximum size of 6000' });
    const result = await postDiscordWebhookChunks({
      webhookUrl: 'https://discord.example/webhook',
      content: 'desk',
      embeds: [
        { title: '① Deep-dive', description: 'A'.repeat(4000) },
        { title: '③ Cross-timeframe', description: 'B'.repeat(4000) },
      ],
      post,
      delayMs: 0,
    });
    expect(result.anyOk).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.chunks.some((chunk) => !chunk.ok && chunk.label.includes('Cross-timeframe'))).toBe(true);
    expect(error.mock.calls.some((call) => String(call[0]).includes('Cross-timeframe') && String(call[0]).includes('failed'))).toBe(true);
    expect(post.mock.calls.some((call) => String(call[0]?.webhookUrl).includes('discord.example'))).toBe(true);
    error.mockRestore();
  });
});

describe('Grok scenario pricing', () => {
  const levels = [
    level(1.1, 'low'),
    level(1.2, 'low'),
    level(1.31, 'high'),
    level(1.45, 'high'),
  ];

  it('walks the stop out to the next swing and steps the target when the nearest is too close', () => {
    const setup = buildSetupAtEntry({
      direction: 'LONG',
      entry: 1.2,
      entrySource: '1h swing',
      spot: 1.284,
      levels,
      atr1h: 0.04,
      minRiskReward: 1.5,
    });
    expect(setup).not.toBeNull();
    expect(setup!.stopLoss).toBeCloseTo(1.1 - inferTick(1.2), 6);
    expect(setup!.stopLoss).toBeLessThan(1.1);
    expect(Math.abs(setup!.entry - setup!.stopLoss) / setup!.entry).not.toBeCloseTo(0.01, 2);
    expect(setup!.targets[0]).toBeCloseTo(1.45, 4);
    expect(setup!.steppedTarget).toBe(true);
    expect(setup!.nearestRr).toBeLessThan(1.5);
    expect(setup!.tradeable).toBe(true);
    expect(setup!.riskRewardRatio).toBeGreaterThanOrEqual(1.5);
  });

  it('keeps the best Grok candidate and labels it when every real target misses the gate', () => {
    const setup = buildSetupAtEntry({
      direction: 'LONG',
      entry: 1.2,
      entrySource: '1h swing',
      spot: 1.284,
      levels: [level(1.1, 'low'), level(1.2, 'low'), level(1.25, 'high')],
      atr1h: 0.04,
      minRiskReward: 1.5,
    });
    expect(setup!.tradeable).toBe(false);
    expect(setup!.reasoning).toMatch(/Not a trade/);
    expect(setup!.riskRewardRatio).toBeGreaterThan(0);
    expect(setup!.riskRewardRatio).toBeLessThan(1.5);
  });

  it('does not invent a setup when Grok returned none, and drops a stale price', () => {
    const bars = flatBars(1.284);
    expect(finalizeDeskTrades({
      modelTrades: [],
      spot: 1.284,
      atr1h: 0.04,
      bars1h: bars,
      swingLookback: 2,
    }).trades).toEqual([]);

    const priced = finalizeDeskTrades({
      modelTrades: [{ direction: 'LONG', entry: 0.78, stopLoss: 0.76, targets: [0.9], reasoning: 'stale' }],
      spot: 1.284,
      atr1h: 0.04,
      bars1h: bars,
      swingLookback: 2,
    });
    expect(priced.trades).toEqual([]);
  });
});

describe('shared snapshot sections', () => {
  it('treats 0.78 as a different regime and 1.27 as the same book', () => {
    const range = { low: 1.2, high: 1.4 };
    expect(narrativeAgreesWithSpot('XRP at 0.78', 1.284, range)).toBe(false);
    expect(narrativeAgreesWithSpot('holding $1.27-1.31 inside a $1.20-1.40 range', 1.284, range)).toBe(true);
  });

  it('names the session that already closed before the pre-London run', () => {
    const session = previousCompletedSession(new Date('2026-12-07T05:45:00.000Z'));
    expect(session.id).toBe('new_york');
    expect(session.end.toISOString()).toBe('2026-12-06T23:00:00.000Z');
  });
});

describe('desk dry run', () => {
  const sample = buildDeskDryRun();

  it('splits BTC and XRP posts without a webhook and keeps one spot', () => {
    for (const chunks of [sample.btcChunks, sample.xrpChunks]) {
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect((chunk.content ?? '').length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
        expect(chunk.embeds.reduce((sum, embed) => sum + embedTextLength(embed), 0)).toBeLessThanOrEqual(DISCORD_LIMITS.embedChars);
      }
    }
    expect(sample.xrp).not.toContain('0.78');
    expect(sample.xrp).toContain('Spot $1.2840');
    const embeds = sample.xrpChunks.flatMap((chunk) => chunk.embeds);
    const cross = embeds.find((embed) => embed.title?.includes('Cross-timeframe'));
    const previous = embeds.find((embed) => embed.title?.includes('Previous session'));
    expect(cross?.description).toContain('Cross-timeframe cache line');
    expect(previous?.description).not.toContain('Cross-timeframe cache line');
    expect(previous?.description).toContain('Open $');
    expect(previous?.description).not.toBe(cross?.description);
    expect(sample.xrp).toContain('Trade tracker unreachable');
    expect(sample.btc).toContain('97500.00');
    expect(sample.btc).toMatch(/R\)|below the 1.5R gate|clears 1.5R/);
  });
});

describe('trade tracker degrade', () => {
  it('returns a timeout instead of hanging', async () => {
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const aborted = new Error('The operation was aborted');
        aborted.name = 'AbortError';
        reject(aborted);
      });
    }));
    const started = Date.now();
    const result = await fetchTracker('http://127.0.0.1:9/api/trades', { headers: { Accept: 'application/json' } }, 50);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1000);
    vi.unstubAllGlobals();
  });

  it('summarises tracker gaps on one line', () => {
    expect(trackerDegradeNote(['book', 'register'])).toBe(
      'Trade tracker unreachable — open book not loaded; new setups not registered.',
    );
    expect(trackerDegradeNote([])).toBeNull();
  });
});

describe('desk model and tracker URL', () => {
  it('uses Grok 4.7 at full reasoning and does not fall back on the desk path', () => {
    expect(DESK_GROK_MODEL).toBe('grok-4.7');
    expect(DESK_GROK_REASONING_EFFORT).toBe('high');
    expect(deskUnavailableContent('XRPUSDT')).toContain("Today's analysis is unavailable");
    expect(deskUnavailableContent('XRPUSDT')).not.toMatch(/LONG|SHORT|entry/i);

    const cron = readFileSync(path.join(root, 'api/cron/discord-btc-pre-london.ts'), 'utf8');
    expect(cron).not.toContain('XAI_FALLBACK_MODEL');
    expect(cron).not.toContain('grok-4-1-fast-reasoning');
    expect(cron).toContain('deskUnavailableContent');

    const multi = readFileSync(path.join(root, 'api/crypto/order-flow-alerts-multi-tf.ts'), 'utf8');
    const desk = multi.slice(
      multi.indexOf('export async function runSystemDeepDive'),
      multi.indexOf('type ChatDeepDiveInput'),
    );
    expect(desk).not.toContain('XAI_FALLBACK_MODEL');
    expect(desk).not.toContain('grok-4-1-fast-reasoning');
    expect(desk).toContain('DESK_GROK_REASONING_EFFORT');
    expect(desk).toContain('no fallback');
  });

  it('points the tracker rewrites at the HTTPS host', () => {
    const vercel = JSON.parse(readFileSync(path.join(root, 'vercel.json'), 'utf8'));
    const rewrites = vercel.rewrites.filter((rule: { source: string }) => rule.source.startsWith('/api/tracker'));
    expect(rewrites).toEqual([
      { source: '/api/tracker/(.*)', destination: 'https://signet.falcon-fpl.com/tracker/api/$1' },
      { source: '/api/tracker', destination: 'https://signet.falcon-fpl.com/tracker/health' },
    ]);
    expect(JSON.stringify(vercel)).not.toContain('5.78.142.246');
  });
});
