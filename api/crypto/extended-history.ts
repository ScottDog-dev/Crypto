// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClerkClient, verifyToken } from '@clerk/backend';

const INTERVAL_MS: Record<string, number> = {
  '1m': 60 * 1000,
  '3m': 3 * 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '12h': 12 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
  '1M': 30 * 24 * 60 * 60 * 1000,
};

// Verify user authentication from Clerk token
async function verifyAuth(req: VercelRequest): Promise<{ userId: string; email: string } | null> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return null;
    }

    const token = authHeader.substring(7);
    const secretKey = process.env.CLERK_SECRET_KEY;

    if (!secretKey) {
      console.error('CLERK_SECRET_KEY not set');
      return null;
    }
    
    const payload = await verifyToken(token, { secretKey });

    if (!payload?.sub) {
      return null;
    }

    const clerk = createClerkClient({ secretKey });
    const user = await clerk.users.getUser(payload.sub);
    const email = user.emailAddresses[0]?.emailAddress || '';

    return { userId: payload.sub, email };
  } catch (error) {
    console.error('Auth verification failed:', error);
    return null;
  }
}

// Database connection

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // Allow unauthenticated access - chart viewing is free
    // Premium features (drawing, AI analysis) are checked on the frontend
    const auth = await verifyAuth(req);
    if (auth) {
      console.log(`📊 Authenticated user: ${auth.userId}`);
    } else {
      console.log('📊 Anonymous access - chart viewing allowed');
    }

    const { symbol, timeframe, endTime: endTimeParam, limit: limitParam } = req.query;
    
    if (!symbol || !timeframe) {
      return res.status(400).json({ error: 'Symbol and timeframe are required' });
    }

    const symbolStr = (symbol as string).toUpperCase().replace('-USD', 'USDT').replace('-', '');
    const intervalStr = timeframe as string;
    
    const binanceInterval = intervalStr === '3m' ? '3m' : 
                           intervalStr === '5m' ? '5m' :
                           intervalStr === '15m' ? '15m' :
                           intervalStr === '30m' ? '30m' :
                           intervalStr === '1h' ? '1h' :
                           intervalStr === '2h' ? '2h' :
                           intervalStr === '4h' ? '4h' :
                           intervalStr === '6h' ? '6h' :
                           intervalStr === '12h' ? '12h' :
                           intervalStr === '1d' ? '1d' :
                           intervalStr === '1w' ? '1w' :
                           intervalStr === '1M' ? '1M' : '1h';

    const defaultCandleCounts: Record<string, number> = {
      '1m': 3000, '3m': 3000, '5m': 3000, '15m': 3000, '30m': 3000,
      '1h': 3000, '2h': 3000, '4h': 3000, '6h': 2000, '12h': 1500,
      '1d': 1000, '1w': 500, '1M': 300,
    };
    // Use a moderate fallback for unrecognized intervals to avoid excessive data fetching
    const candlesNeeded = limitParam
      ? Math.min(parseInt(limitParam as string, 10), 5000)
      : (defaultCandleCounts[binanceInterval] ?? 3000);
    const intervalMs = INTERVAL_MS[binanceInterval] || 60 * 60 * 1000;
    const endTime = endTimeParam ? parseInt(endTimeParam as string, 10) * 1000 : Date.now();
    const startTime = endTime - (candlesNeeded * intervalMs);

    console.log(`📊 Fetching extended history: ${symbolStr} ${binanceInterval} for user ${auth?.userId || 'anonymous'}`);

    const allCandles: any[] = [];
    let currentEnd = endTime;

    while (currentEnd > startTime && allCandles.length < candlesNeeded) {
      const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbolStr}&interval=${binanceInterval}&limit=1000&endTime=${currentEnd}`;
      
      const response = await fetch(url);
      
      if (!response.ok) {
        const errorText = await response.text();
        console.error(`❌ Binance API error: ${response.status}`, errorText);
        throw new Error(`Binance API error: ${response.status}`);
      }
      
      const klines = await response.json();
      
      if (!klines.length) break;
      
      const candles = klines.map((k: any[]) => ({
        time: Math.floor(k[0] / 1000),
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5])
      }));
      
      allCandles.unshift(...candles);
      
      currentEnd = klines[0][0] - 1;
      
      if (klines.length < 1000) break;
    }

    const uniqueCandles = allCandles
      .filter((candle, index, arr) => 
        index === arr.findIndex(c => c.time === candle.time)
      )
      .sort((a, b) => a.time - b.time)
      .slice(-candlesNeeded);

    res.json({
      symbol: symbolStr,
      timeframe: intervalStr,
      candleCount: uniqueCandles.length,
      startTime: uniqueCandles.length > 0 ? uniqueCandles[0].time : null,
      endTime: uniqueCandles.length > 0 ? uniqueCandles[uniqueCandles.length - 1].time : null,
      candles: uniqueCandles,
    });

  } catch (error: any) {
    console.error('Error fetching extended history:', error);
    res.status(500).json({ error: error.message });
  }
}
