// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { useEffect, useRef } from 'react';
import { IChartApi, ISeriesApi } from 'lightweight-charts';
import { TradePrimitive } from '@/lib/chartPrimitives/TradePrimitive';
import type { ManualTrade } from '@/lib/chartPrimitives/TradePrimitive';

interface TradeZoneRendererProps {
  chart: IChartApi | null;
  candleSeries: ISeriesApi<'Candlestick'> | null;
  trades: ManualTrade[];
  currentTime: number;
  timeframe: string;
}

export function TradeZoneRenderer({ chart, candleSeries, trades, currentTime, timeframe }: TradeZoneRendererProps) {
  const primitiveRef = useRef<TradePrimitive | null>(null);

  // Render trades that belong to the current timeframe.
  // Also include legacy trades that pre-date the timeframe field so they remain visible.
  const timeframeTrades = trades.filter(t => !t.timeframe || t.timeframe === timeframe);

  useEffect(() => {
    if (!chart || !candleSeries) return;

    // Use the latest currentTime available at mount time.  When navigating
    // back to the page, candle data may already be loaded so currentTime is
    // the timestamp of the most recent candle – exactly what the primitive
    // needs to avoid collapsing open trade boxes to 1 px.
    const primitive = new TradePrimitive(timeframeTrades, currentTime);
    try {
      candleSeries.attachPrimitive(primitive);
      primitiveRef.current = primitive;
      // Explicitly trigger an update after attachment so the primitive redraws
      // with the current trades in case _requestUpdate was not yet available
      // during construction.
      primitive.update(timeframeTrades, currentTime);
    } catch (e) {
      console.error('Failed to attach TradePrimitive:', e);
    }

    return () => {
      try { candleSeries.detachPrimitive(primitive); } catch (e) {
        console.warn('Failed to detach TradePrimitive:', e);
      }
      if (primitiveRef.current === primitive) primitiveRef.current = null;
    };
    // Re-create the primitive when currentTime becomes available (0 → real
    // timestamp) so open trades don't stay collapsed if the chart/series
    // refs were ready before candle data loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chart, candleSeries, currentTime]);

  useEffect(() => {
    if (primitiveRef.current) {
      primitiveRef.current.update(timeframeTrades, currentTime);
    }
  }, [timeframeTrades, currentTime]);

  return null;
}
