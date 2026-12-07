// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClerkClient, verifyToken } from '@clerk/backend';
import OpenAI from 'openai';

import { MONTHLY_AI_CREDITS } from '../../shared/aiUsageTiers.js';

const ALLOWED_TIERS = ['intermediate', 'pro', 'elite'];
const ADMIN_EMAIL = 'beartec@beartec.uk';

const AI_MIN_RISK_REWARD_RATIO = 1.5;
const XAI_PRIMARY_MODEL = process.env.XAI_PRIMARY_MODEL || 'grok-4.6';
const XAI_FALLBACK_MODEL = process.env.XAI_FALLBACK_MODEL || 'grok-4-1-fast-reasoning';
const XAI_THINKING_BUDGET = parseInt(process.env.XAI_THINKING_BUDGET || '5000', 10);

function extractTextContent(message: any): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    const textBlock = message.content.find((b: any) => b.type === 'text');
    if (textBlock?.text) return textBlock.text;
    const reasoningBlock = message.content.find((b: any) => b.type === 'reasoning_content' || b.type === 'thinking');
    return reasoningBlock?.thinking || reasoningBlock?.text || '';
  }
  return '';
}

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

async function getDb() {
  const pg = await import('pg');
  const Pool = pg.default?.Pool || pg.Pool;
  const pool = new (Pool as any)({ 
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
    query_timeout: 5000
  });
  return pool;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await verifyAuth(req);
  if (!auth) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const { email } = auth;
  const isAdmin = email === ADMIN_EMAIL;
  let pool: any = null;

  console.log('📥 Order flow alerts API called for:', email);

  try {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ 
        error: 'AI service not configured',
        available: false,
        alerts: []
      });
    }

    const { 
      symbol, interval, currentPrice, cvd, cvdTrend, poc, vah, val, 
      bullishOBCount, bearishOBCount, bullFVGCount, bearFVGCount,
      buyImbalancesCount, sellImbalancesCount, absorptionCount,
      hiddenDivergenceCount, liquidityGrabCount,
      orderflowData, liquidationData,
      absorption = [], hiddenDivergences = [], liquidityGrabs = [],
      bullishOB = [], bearishOB = [], bullFVG = [], bearFVG = [],
      swingHighs = [], swingLows = [],
      cci = 0, adx = 0, plusDI = 0, minusDI = 0,
      rsi = 50, macd = 0, macdSignal = 0, macdHistogram = 0,
      obv: _obv = 0, obvTrend = 'neutral', mfi = 50,
      atr = 0, stochK = 50, stochD = 50,
      bbMiddle = 0, bbUpper = 0, bbLower = 0, bbBandwidth = 0,
      mode: requestedMode
    } = req.body;
    const { getAiTraderMode } = await import('../_lib/aiTraderModes.js');
    const { isCryptoAiDeepDiveCacheFresh } = await import('../_lib/cryptoAiConfig.js');
    const traderMode = getAiTraderMode(requestedMode);
    
    // Helper to format Unix timestamp to readable date/time
    const formatEventTime = (timestamp: number) => {
      const date = new Date(timestamp * 1000);
      return date.toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
    };

    if (!symbol || !currentPrice) {
      return res.status(400).json({ error: 'Missing required data' });
    }

    let tier = 'free';
    let cryptoUserId: number | null = null;
    let aiCreditsUsed = 0;
    let aiLimit = 0;
    let dbAvailable = false;
    let minRiskReward = AI_MIN_RISK_REWARD_RATIO;
    let minConfluence = 3;

    try {
      pool = await getDb();

      const userResult = await pool.query(
        'SELECT id FROM crypto_users WHERE email = $1',
        [email]
      );

      if (userResult.rows.length > 0) {
        cryptoUserId = userResult.rows[0].id;
        dbAvailable = true;

        const subResult = await pool.query(
          `SELECT tier, ai_credits, ai_credits_reset_at, min_risk_reward, min_confluence
           FROM crypto_subscriptions WHERE user_id = $1`,
          [cryptoUserId]
        );

        const subscription = subResult.rows[0];
        tier = subscription?.tier || 'free';
        aiLimit = MONTHLY_AI_CREDITS[tier] || 0;
        aiCreditsUsed = subscription?.ai_credits || 0;
        minRiskReward = Number(subscription?.min_risk_reward ?? AI_MIN_RISK_REWARD_RATIO);
        minConfluence = Number(subscription?.min_confluence ?? 3);
        const resetAt = subscription?.ai_credits_reset_at ? new Date(subscription.ai_credits_reset_at) : null;

        const now = new Date();
        const shouldReset = !resetAt || 
          (resetAt.getMonth() !== now.getMonth() || resetAt.getFullYear() !== now.getFullYear());

        if (shouldReset && subscription) {
          aiCreditsUsed = 0;
          await pool.query(
            'UPDATE crypto_subscriptions SET ai_credits = 0, ai_credits_reset_at = NOW() WHERE user_id = $1',
            [cryptoUserId]
          );
        }
      }
    } catch (dbError) {
      console.error('DB connection error:', dbError);
      if (isAdmin) {
        tier = 'elite';
        aiLimit = 999;
        console.log('Admin bypass enabled due to DB error');
      }
    }

    if (!isAdmin && !ALLOWED_TIERS.includes(tier)) {
      try { await pool?.end(); } catch {}
      return res.status(403).json({ 
        error: 'Subscription required',
        message: 'AI analysis requires Intermediate tier or higher'
      });
    }

    const aiCreditsRemaining = isAdmin ? 999 : (aiLimit - aiCreditsUsed);

    if (!isAdmin && aiCreditsRemaining <= 0) {
      try { await pool?.end(); } catch {}
      return res.status(403).json({ 
        error: 'No AI credits remaining',
        message: `You've used all ${aiLimit} AI credits for this month. Credits reset on the 1st.`,
        creditsRemaining: 0,
        creditsLimit: aiLimit,
        tier
      });
    }

    if (pool && dbAvailable) {
      try {
        const cacheResult = await pool.query(
          `SELECT ai_narration, updated_at
           FROM crypto_scan_cache
           WHERE symbol = $1
             AND interval = $2
             AND mode = $3
             AND higher_timeframe IS NULL
             AND lower_timeframe IS NULL
           LIMIT 1`,
          [symbol, interval, traderMode.id]
        );

        const cachedAnalysis = cacheResult.rows[0];
        if (cachedAnalysis && isCryptoAiDeepDiveCacheFresh(cachedAnalysis.updated_at, interval)) {
          if (!isAdmin && cryptoUserId) {
            await pool.query(
              'UPDATE crypto_subscriptions SET ai_credits = ai_credits + 1, updated_at = NOW() WHERE user_id = $1',
              [cryptoUserId]
            );
          }

          const aiNarration = typeof cachedAnalysis.ai_narration === 'string'
            ? JSON.parse(cachedAnalysis.ai_narration)
            : (cachedAnalysis.ai_narration || {});
          await pool.end();
          return res.json({
            ...(aiNarration.result || { alerts: [], marketInsights: null }),
            mode: traderMode.id,
            cached: true,
            creditsRemaining: isAdmin ? 999 : Math.max(0, aiCreditsRemaining - 1),
            indicatorData: aiNarration.indicatorData || null,
          });
        }
      } catch (cacheError) {
        console.error('Shared cache check failed, proceeding with fresh analysis:', cacheError);
      }
    }

    // Calculate price range from swing pivots
    const allPrices = [...swingHighs.map((s: any) => s.price), ...swingLows.map((s: any) => s.price)].filter(Boolean);
    const rangeHigh = allPrices.length > 0 ? Math.max(...allPrices) : currentPrice;
    const rangeLow = allPrices.length > 0 ? Math.min(...allPrices) : currentPrice;

    let orderflowAnalysis = '';
    if (orderflowData) {
      const oiDelta = orderflowData?.openInterest?.delta || 0;
      const oiTrend = orderflowData?.openInterest?.trend || 'neutral';
      const oiCurrent = orderflowData?.openInterest?.current || 0;
      const fundingValue = orderflowData?.fundingRate?.rate || 0;
      const fundingBias = orderflowData?.fundingRate?.bias || 'neutral';
      const lsRatio = orderflowData?.longShortRatio?.ratio || 1.0;

      orderflowAnalysis = `
**PROFESSIONAL ORDERFLOW DATA:**
- Open Interest: ${oiCurrent > 0 ? oiCurrent.toLocaleString() : 'N/A'} (${oiTrend.toUpperCase()}, ${oiDelta > 0 ? '+' : ''}${oiDelta.toFixed(2)}% change)
- Funding Rate: ${fundingValue.toFixed(4)}% (${fundingBias.toUpperCase()} bias)
- Long/Short Ratio: ${lsRatio.toFixed(2)} (${lsRatio > 1.2 ? 'LONGS DOMINANT' : lsRatio < 0.8 ? 'SHORTS DOMINANT' : 'BALANCED'})`;
    }

    let liquidationAnalysis = '';
    if (liquidationData && liquidationData.topClusters && liquidationData.topClusters.length > 0) {
      const clusters = liquidationData.topClusters;
      const clusterList = clusters.map((c: any, i: number) => 
        `  ${i + 1}. $${c.price.toFixed(4)} (vol: ${c.volume.toFixed(0)})`
      ).join('\n');
      
      liquidationAnalysis = `
**LIQUIDATION HEATMAP:**
- Price position: ${liquidationData.currentPricePosition === 'upper_half' ? 'UPPER HALF' : 'LOWER HALF'} of range
- Highest liquidation cluster: $${liquidationData.highestCluster?.price.toFixed(4) || 'N/A'}
- Top liquidation levels:
${clusterList}
- INTERPRETATION: Price often moves toward liquidity clusters to trigger stops before reversing`;
    }

    const rsiInterpretation = rsi > 70 ? 'OVERBOUGHT' : rsi < 30 ? 'OVERSOLD' : 'NEUTRAL';
    const macdInterpretation = macdHistogram > 0 && macd > macdSignal ? 'BULLISH MOMENTUM' : 
                               macdHistogram < 0 && macd < macdSignal ? 'BEARISH MOMENTUM' : 'MIXED';
    const mfiInterpretation = mfi > 80 ? 'OVERBOUGHT (money flowing out)' : 
                              mfi < 20 ? 'OVERSOLD (money flowing in)' : 'NEUTRAL';
    const adxInterpretation = adx > 40 ? 'STRONG TREND' : adx > 25 ? 'TRENDING' : 'WEAK/RANGING';
    const diInterpretation = plusDI > minusDI ? 'BULLISH' : 'BEARISH';

    // Send up to 3 unmitigated FVG zones with price ranges so the model can reference specific levels
    const topBullFVGs = bullFVG.slice(-3).map((fvg: any) => `$${fvg.low?.toFixed(4)}-$${fvg.high?.toFixed(4)} [${formatEventTime(fvg.time)}]`).join(' | ');
    const topBearFVGs = bearFVG.slice(-3).map((fvg: any) => `$${fvg.low?.toFixed(4)}-$${fvg.high?.toFixed(4)} [${formatEventTime(fvg.time)}]`).join(' | ');
      
    // ===== MODE-AWARE, TOOL-DRIVEN ANALYSIS =====
    // The selected AI trader mode brings its own persona, validity criteria and
    // preferred tools so an indicator trader is never judged by FVG rules and vice-versa.

    // Recompute institutional figures for the tool payload (scoped locally above).
    const instOiTrend = orderflowData?.openInterest?.trend || 'N/A';
    const instOiDelta = orderflowData?.openInterest?.delta || 0;
    const instFunding = orderflowData?.fundingRate?.rate || 0;
    const instFundingBias = orderflowData?.fundingRate?.bias || 'neutral';
    const instLsRatio = orderflowData?.longShortRatio?.ratio || 1.0;

    // Tool payloads are backed by data already computed/received above. Rather than
    // dumping everything into one prompt, the model pulls only what it needs on
    // demand via function calls ("drip then deep").
    const toolData: Record<string, any> = {
      getIndicators: {
        note: 'Classic technical indicators.',
        rsi: { value: Number(rsi.toFixed(2)), label: rsiInterpretation },
        macd: { value: Number(macd.toFixed(4)), signal: Number(macdSignal.toFixed(4)), histogram: Number(macdHistogram.toFixed(4)), label: macdInterpretation },
        stochastic: { k: Number(stochK.toFixed(2)), d: Number(stochD.toFixed(2)) },
        mfi: { value: Number(mfi.toFixed(2)), label: mfiInterpretation },
        cci: { value: Number(cci.toFixed(2)), label: cci > 100 ? 'overbought' : cci < -100 ? 'oversold' : 'neutral' },
        adx: { value: Number(adx.toFixed(2)), label: adxInterpretation, plusDI: Number(plusDI.toFixed(2)), minusDI: Number(minusDI.toFixed(2)), bias: diInterpretation },
        bollinger: { middle: Number(bbMiddle.toFixed(4)), upper: Number(bbUpper.toFixed(4)), lower: Number(bbLower.toFixed(4)), bandwidth: Number(bbBandwidth.toFixed(4)) },
        atr: Number(atr.toFixed(4)),
        obvTrend,
      },
      getSmcStructures: {
        note: 'Smart-Money structures: unmitigated FVGs, order blocks, BOS/CHoCH, liquidity and swings.',
        range: { low: Number(rangeLow.toFixed(4)), high: Number(rangeHigh.toFixed(4)) },
        swingHighs: swingHighs.slice(-20).map((s: any) => Number(s.price?.toFixed(4))),
        swingLows: swingLows.slice(-20).map((s: any) => Number(s.price?.toFixed(4))),
        bullishOrderBlocks: bullishOB.map((ob: any) => `$${ob.low?.toFixed(4)}-$${ob.high?.toFixed(4)}`),
        bearishOrderBlocks: bearishOB.map((ob: any) => `$${ob.low?.toFixed(4)}-$${ob.high?.toFixed(4)}`),
        bullishFVGs_nearestFirst: topBullFVGs || 'none',
        bearishFVGs_nearestFirst: topBearFVGs || 'none',
        counts: {
          orderBlocks: { bullish: bullishOBCount || 0, bearish: bearishOBCount || 0 },
          fvgs: { bullish: bullFVGCount || 0, bearish: bearFVGCount || 0 },
          imbalances: { buy: buyImbalancesCount || 0, sell: sellImbalancesCount || 0 },
          absorption: absorptionCount || 0,
          hiddenDivergences: hiddenDivergenceCount || 0,
          liquidityGrabs: liquidityGrabCount || 0,
        },
        recentLiquidityGrabs: liquidityGrabs.slice(-3).map((lg: any) => ({ type: lg.type, price: Number(lg.price?.toFixed(4)) })),
      },
      getVolumeProfile: {
        note: 'Volume-profile levels, VWAP context, CVD and OBV.',
        poc: poc != null ? Number(poc.toFixed(4)) : null,
        vah: vah != null ? Number(vah.toFixed(4)) : null,
        val: val != null ? Number(val.toFixed(4)) : null,
        cvd: { value: Number(Number(cvd || 0).toFixed(0)), trend: cvdTrend || 'neutral' },
        obvTrend,
        currentPrice: Number(currentPrice.toFixed(4)),
      },
      getInstitutional: {
        note: 'Institutional positioning: open interest, funding rate and long/short ratio.',
        openInterest: { trend: instOiTrend, deltaPct: Number(instOiDelta.toFixed(2)) },
        fundingRatePct: Number(instFunding.toFixed(4)),
        fundingBias: instFundingBias,
        longShortRatio: Number(instLsRatio.toFixed(2)),
        liquidationClusters: liquidationData?.topClusters?.slice(0, 5)?.map((c: any) => Number(c.price?.toFixed(4))) || [],
      },
    };

    const toolDescriptions: Record<string, string> = {
      getIndicators: 'Get classic technical indicators (RSI, MACD, Stochastic, ADX/DI, Bollinger Bands, CCI, MFI, ATR, OBV).',
      getSmcStructures: 'Get Smart-Money structures: unmitigated FVGs, order blocks, BOS/CHoCH, liquidity grabs and swing points.',
      getVolumeProfile: 'Get volume-profile levels (POC/VAH/VAL), CVD and OBV.',
      getInstitutional: 'Get institutional positioning: open interest, funding rate, long/short ratio and liquidation clusters.',
    };
    const toolNames = Object.keys(toolData);
    const tools = toolNames.map((name) => ({
      type: 'function',
      function: {
        name,
        description: toolDescriptions[name],
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    }));
    const preferredToolsStr = traderMode.preferredTools.filter((t) => toolNames.includes(t)).join(', ') || toolNames.join(', ');

    const positionInRange = rangeHigh !== rangeLow ? ((currentPrice - rangeLow) / (rangeHigh - rangeLow) * 100).toFixed(1) : '50';
    const userPrompt = `${symbol} | ${interval}
Current price: $${currentPrice.toFixed(4)} | Position in range: ${positionInRange}% (0%=low, 100%=high) | ATR: $${atr.toFixed(4)}

You are analysing in ${traderMode.label} mode. Use the available tools to pull the data you need before deciding — start with: ${preferredToolsStr}. Call additional tools only if they add value. Do NOT assume data you have not fetched.

MODE VALIDITY CRITERIA:
${traderMode.validityCriteria}

GENERAL RULES:
- STOP LOSS just behind the invalidation structure (the swing pivot, FVG boundary, or order block that would invalidate the setup). No ATR padding.
- Every entry must have a concrete justification appropriate to this mode — never a blind "enter at current price".
- Prefer mapping the next high-probability setup(s), even if they are still pending. A valid setup can wait for price to reach a trigger zone before activating.
- Explicitly detect reversal/structure-shift triggers such as a higher-low after a downtrend or a lower-high after an uptrend when the local confluence supports it.
- Populate htfRelationship as "with-trend" when the setup follows the dominant local structure/bias, or "counter-trend" when it fades that structure.
- Min R/R ≥ ${minRiskReward} to TP1. Discard any setup that cannot achieve this.
- Require at least ${minConfluence} confirming signals for a trade. Grade A+ (6+), A (5), B (4), C (3).
- Do NOT force sequenced or linked scenarios. Return any standalone valid setup on its own merit; a natural flow into another zone is optional commentary only.
- If no valid setup exists for this mode, return empty alerts and explain the live read plus the key zones to watch in marketInsights (still populate bias and keyLevels).

Return ONLY valid JSON:
{
  "alerts": [
    {
      "grade": "A+/A/B/C",
      "direction": "LONG/SHORT",
      "htfRelationship": "with-trend/counter-trend",
      "triggerZone": "e.g. $1.3200-$1.3250 demand FVG",
      "triggerCondition": "e.g. price trades into the zone and reacts with confirmation",
      "entryZone": "e.g. $1.3200-$1.3250 or 'RSI oversold reversal + MACD cross'",
      "entry": "scenario trigger price level",
      "stopLoss": "scenario invalidation price level",
      "slRationale": "structural invalidation justification",
      "targets": ["first reference level", "second reference level"],
      "tp1Rationale": "level-to-level justification",
      "tp2Rationale": "next major level",
      "confluenceSignals": ["signal1", "signal2", "signal3"],
      "confluenceCount": 5,
      "riskRewardRatio": 2.1,
      "reasoning": "why this setup is valid and what activates it"
    }
  ],
  "marketInsights": {
    "summary": "structure/momentum, the next valid setup(s) or key zones to watch, and why a trade is or is not valid for this mode.",
    "bias": "BULLISH/BEARISH/NEUTRAL",
    "keyLevels": ["level 1", "level 2"]
  }
}`;

    const openai = new OpenAI({
      baseURL: 'https://api.x.ai/v1',
      apiKey: apiKey,
      timeout: 250000,
    });

    console.log(`🤖 Calling xAI (${traderMode.id} mode, tool-driven) for order flow analysis...`);
    const startTime = Date.now();

    // Bounded tool-calling loop: the model calls tools to fetch data, we return the
    // pre-computed payloads, and it produces a final JSON answer.
    const runWithTools = async (): Promise<any> => {
      const messages: any[] = [
        { role: 'system', content: `${traderMode.systemPrompt} Require an illustrative distance ratio of at least ${minRiskReward}:1 to the first reference level, at least ${minConfluence} confirming signals. The invalidation level (stopLoss field) sits just behind the invalidation structure (swing pivot / FVG boundary / order block). No ATR padding. Prefer conditional (pending) scenarios with triggerZone and triggerCondition when price has not reached the level yet. Return standalone scenarios without forcing sequencing. If no genuine scenario exists for your mode, say so clearly rather than forcing one.` },
        { role: 'user', content: userPrompt },
      ];
      const maxIterations = 6;
      let activeModel = XAI_PRIMARY_MODEL;
      let usedFallback = false;
      for (let i = 0; i < maxIterations; i++) {
        let resp: any;
        try {
          resp = await (openai.chat.completions.create as any)({
            model: activeModel,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.3,
            max_tokens: 16000,
          });
        } catch (modelError: any) {
          if (!usedFallback) {
            console.warn(`⚠️ ${activeModel} failed (${modelError.message}), falling back to ${XAI_FALLBACK_MODEL}`);
            activeModel = XAI_FALLBACK_MODEL;
            usedFallback = true;
            i--; // retry this iteration with the fallback model
            continue;
          }
          throw modelError;
        }
        const message = resp.choices?.[0]?.message;
        const toolCalls = message?.tool_calls;
        if (!toolCalls || toolCalls.length === 0) {
          return resp;
        }
        messages.push(message);
        for (const call of toolCalls) {
          const fnName = call?.function?.name;
          const payload = toolData[fnName] ?? { error: `Unknown tool: ${fnName}` };
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
        }
      }
      // Iteration cap reached — ask once more without tools for a final answer.
      return await openai.chat.completions.create({
        model: activeModel,
        messages,
        temperature: 0.3,
        max_tokens: 16000,
      });
    };

    const completion: any = await runWithTools();

    const duration = Date.now() - startTime;
    console.log(`✅ Grok response received in ${duration}ms`);

    const rawContent = extractTextContent(completion.choices[0]?.message);
    
    let result: { alerts: any[]; marketInsights: any } = { alerts: [], marketInsights: {} };
    
    try {
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const rawAlerts = Array.isArray(parsed.alerts) ? parsed.alerts : [];

        // Post-processing: enforce R/R >= AI_MIN_RISK_REWARD_RATIO server-side
        const filteredAlerts = rawAlerts
          .map((a: any) => {
            const entryNum = parseFloat(String(a.entry).replace(/[^0-9.-]/g, '')) || 0;
            const slNum = parseFloat(String(a.stopLoss).replace(/[^0-9.-]/g, '')) || 0;
            const tp1Num = parseFloat(String(a.targets?.[0]).replace(/[^0-9.-]/g, '')) || 0;
            const risk = Math.abs(entryNum - slNum);
            const reward = Math.abs(tp1Num - entryNum);
            const rr = risk > 0 && reward > 0 ? reward / risk : 0;
            return {
              grade: a.grade || 'C',
              direction: a.direction || 'NEUTRAL',
              htfRelationship: a.htfRelationship === 'counter-trend' ? 'counter-trend' : 'with-trend',
              triggerZone: a.triggerZone || '',
              triggerCondition: a.triggerCondition || '',
              entryZone: a.entryZone || '',
              entry: a.entry || 'N/A',
              stopLoss: a.stopLoss || 'N/A',
              slRationale: a.slRationale || '',
              targets: Array.isArray(a.targets) ? a.targets : [],
              tp1Rationale: a.tp1Rationale || '',
              tp2Rationale: a.tp2Rationale || '',
              confluenceSignals: Array.isArray(a.confluenceSignals) ? a.confluenceSignals : [],
              confluenceCount: typeof a.confluenceCount === 'number' ? a.confluenceCount : 0,
              riskRewardRatio: parseFloat(rr.toFixed(2)),
              reasoning: a.reasoning || '',
              _rr: rr
            };
          })
          .filter((a: any) => a._rr >= minRiskReward && Math.max(a.confluenceCount || 0, Array.isArray(a.confluenceSignals) ? a.confluenceSignals.length : 0) >= minConfluence)
          .map(({ _rr, ...a }: any) => a);

        result = {
          alerts: filteredAlerts,
          marketInsights: {
            summary: parsed.marketInsights?.summary || '',
            bias: parsed.marketInsights?.bias || 'NEUTRAL',
            keyLevels: Array.isArray(parsed.marketInsights?.keyLevels) ? parsed.marketInsights.keyLevels : [],
            noTradesReason: parsed.marketInsights?.noTradesReason || ''
          }
        };
      }
    } catch (parseError: any) {
      console.error('❌ Failed to parse Grok response:', parseError.message);
      result = { alerts: [], marketInsights: { summary: rawContent.substring(0, 500) } };
    }

    if (!isAdmin && cryptoUserId && pool && dbAvailable) {
      try {
        await pool.query(
          'UPDATE crypto_subscriptions SET ai_credits = ai_credits + 1, updated_at = NOW() WHERE user_id = $1',
          [cryptoUserId]
        );

        const existingCache = await pool.query(
          `SELECT id FROM crypto_ai_analyses WHERE user_id = $1 AND symbol = $2 AND interval = $3`,
          [cryptoUserId, symbol, interval]
        );

        if (existingCache.rows.length > 0) {
          await pool.query(
            `UPDATE crypto_ai_analyses 
             SET alerts = $1::jsonb, market_insights = $2::jsonb, orderflow_data = $3::jsonb, updated_at = NOW() 
             WHERE user_id = $4 AND symbol = $5 AND interval = $6`,
            [JSON.stringify(result.alerts), JSON.stringify(result.marketInsights), JSON.stringify(orderflowData || {}), cryptoUserId, symbol, interval]
          );
        } else {
          await pool.query(
            `INSERT INTO crypto_ai_analyses (id, user_id, symbol, interval, alerts, market_insights, orderflow_data, created_at, updated_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, NOW(), NOW())`,
            [cryptoUserId, symbol, interval, JSON.stringify(result.alerts), JSON.stringify(result.marketInsights), JSON.stringify(orderflowData || {})]
          );
        }
      } catch (dbWriteError) {
        console.error('Failed to update credits/cache:', dbWriteError);
      }
    }

    try { await pool?.end(); } catch {}

    const finalCreditsRemaining = isAdmin ? 999 : Math.max(0, aiLimit - aiCreditsUsed - 1);
    console.log(`📤 Sending response with ${result.alerts.length} alerts, credits remaining: ${finalCreditsRemaining}`);
    
    // Build indicatorData for frontend display (matching server/routes.ts structure)
    const allPricesForRange = [...swingHighs.map((s: any) => s.price), ...swingLows.map((s: any) => s.price)].filter(Boolean);
    const rangeHighVal = allPricesForRange.length > 0 ? Math.max(...allPricesForRange) : currentPrice;
    const rangeLowVal = allPricesForRange.length > 0 ? Math.min(...allPricesForRange) : currentPrice;
    const priceChange = rangeLowVal > 0 ? ((currentPrice - rangeLowVal) / rangeLowVal * 100) : 0;
    
    // Extract orderflow values
    const oiData = orderflowData?.openInterest || {};
    const fundingData = orderflowData?.fundingRate || {};
    const lsData = orderflowData?.longShortRatio || {};
    
    const oiTrend = oiData.trend || 'neutral';
    const oiDelta = oiData.delta || 0;
    const fundingValue = fundingData.rate || fundingData.value || 0;
    const fundingBias = fundingData.bias || 'neutral';
    const lsRatio = lsData.ratio || lsData.value || 1.0;
    
    const indicatorDataForResponse = {
      // Market Data
      price: currentPrice,
      priceChange,
      swingHighs: swingHighs.slice(-3),
      swingLows: swingLows.slice(-3),
      volumeProfile: { poc, vah, val },
      cvd: { value: cvd, trend: cvdTrend },
      obv: { value: _obv, divergence: null },
      // Oscillators & Momentum
      rsi: { value: rsi, label: rsi > 70 ? 'OVERBOUGHT' : rsi < 30 ? 'OVERSOLD' : 'neutral' },
      macd: { 
        histogram: macdHistogram,
        crossover: 'none',
        divergence: null,
        momentum: macdHistogram > 0 ? 'bullish' : 'bearish'
      },
      cci: { value: cci, label: cci > 100 ? 'OVERBOUGHT' : cci < -100 ? 'OVERSOLD' : 'neutral' },
      stochastic: { k: stochK, d: stochD, crossover: 'none', label: stochK > 80 ? 'OVERBOUGHT' : stochK < 20 ? 'OVERSOLD' : 'neutral' },
      mfi: { value: mfi, label: mfi > 80 ? 'OVERBOUGHT' : mfi < 20 ? 'OVERSOLD' : 'neutral', divergence: null },
      cmf: { value: 0, label: 'neutral' },
      // Trend & Volatility
      adx: { value: adx, label: adx > 25 ? 'STRONG TREND' : adx < 20 ? 'weak' : 'moderate' },
      diPlusMinus: { plusDI, minusDI, momentum: plusDI > minusDI ? 'bullish' : 'bearish' },
      atr: { value: atr },
      bollingerBands: { middle: bbMiddle, upper: bbUpper, lower: bbLower, bandwidth: bbBandwidth, squeeze: bbBandwidth < 4 },
      vwap: { value: poc || currentPrice, label: 'neutral' },
      // SMC/ICT Structure
      bos: 'none',
      choch: 'none',
      displacement: { active: false, direction: null },
      // Orderflow Counts
      orderBlocks: { bullish: bullishOB.length, bearish: bearishOB.length },
      fvgs: { bullish: bullFVG.length, bearish: bearFVG.length },
      imbalances: { buy: buyImbalancesCount || 0, sell: sellImbalancesCount || 0 },
      absorption: absorption.length,
      liquidityGrabs: liquidityGrabs.length,
      // Institutional
      openInterest: { trend: oiTrend, delta: oiDelta },
      fundingRate: { value: fundingValue, bias: fundingBias },
      longShortRatio: { value: lsRatio, label: lsRatio > 1.2 ? 'longs dominant' : lsRatio < 0.8 ? 'shorts dominant' : 'balanced' }
    };

    if (pool && dbAvailable) {
      try {
        await pool.query(
          `INSERT INTO crypto_scan_cache (
             id, symbol, interval, mode, scores, ai_narration, created_at, updated_at
           ) VALUES (
             gen_random_uuid(), $1, $2, $3, '{}'::jsonb, $4::jsonb, NOW(), NOW()
           )
           ON CONFLICT (symbol, interval, mode)
           DO UPDATE SET
             ai_narration = EXCLUDED.ai_narration,
             higher_timeframe = NULL,
             lower_timeframe = NULL,
             updated_at = NOW()`,
          [symbol, interval, traderMode.id, JSON.stringify({ result, indicatorData: indicatorDataForResponse })]
        );
      } catch (sharedCacheError) {
        console.error('Failed to update shared deep-dive cache:', sharedCacheError);
      }
    }
    
    res.json({
      ...result,
      mode: traderMode.id,
      cached: false,
      creditsRemaining: finalCreditsRemaining,
      indicatorData: indicatorDataForResponse
    });

  } catch (error: any) {
    const errorDetails = {
      message: error.message,
      status: error.status || error.response?.status,
      code: error.code || error.response?.data?.error?.code,
      type: error.type || error.response?.data?.error?.type,
    };
    console.error('Order flow alerts error:', JSON.stringify(errorDetails, null, 2));
    
    try { await pool?.end(); } catch {}
    
    let userMessage = 'Analysis failed';
    if (errorDetails.status === 401 || errorDetails.status === 403) {
      userMessage = 'AI service authentication error';
    } else if (errorDetails.status === 429) {
      userMessage = 'AI service rate limited - please try again later';
    } else if (errorDetails.status === 404) {
      userMessage = 'AI model unavailable';
    } else if (errorDetails.message?.includes('timeout')) {
      userMessage = 'AI service timeout - please try again';
    } else if (errorDetails.message) {
      userMessage = errorDetails.message;
    }
    
    res.status(500).json({ 
      error: userMessage,
      details: process.env.NODE_ENV === 'development' ? errorDetails : undefined,
      alerts: []
    });
  }
}

export const config = {
  maxDuration: 300,
  memory: 1024,
};
