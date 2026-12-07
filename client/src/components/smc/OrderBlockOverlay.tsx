// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { useEffect, useRef } from 'react';
import { IChartApi, HistogramSeries, LineSeries, ISeriesApi } from 'lightweight-charts';
import type { CandleData } from '@/types/chart.types';

interface OrderBlockOverlayProps {
  chart: IChartApi | null;
  orderBlocks: any[];
  show: boolean;
  candles: CandleData[];
}

export function OrderBlockOverlay({
  chart,
  orderBlocks,
  show,
  candles
}: OrderBlockOverlayProps) {
  const orderBlocksRefs = useRef<Array<{ upper?: ISeriesApi<'Line'>; lower?: ISeriesApi<'Line'>; fill?: ISeriesApi<'Histogram'> }>>([]);

  useEffect(() => {
    if (!chart || candles.length === 0) return;
    
    // Clear previous order blocks
    const removed = new Set<ISeriesApi<any>>();
    orderBlocksRefs.current.forEach(ob => {
      try {
        if (ob.upper && !removed.has(ob.upper)) {
          chart.removeSeries(ob.upper);
          removed.add(ob.upper);
        }
        if (ob.lower && !removed.has(ob.lower)) {
          chart.removeSeries(ob.lower);
          removed.add(ob.lower);
        }
        if (ob.fill && !removed.has(ob.fill)) {
          chart.removeSeries(ob.fill);
          removed.add(ob.fill);
        }
      } catch (e) {}
    });
    orderBlocksRefs.current = [];
    
    if (show) {
      const lastTime = candles[candles.length - 1].time;
      
      // Render each order block as a shaded box like FVG
      for (const ob of orderBlocks.slice(-20)) { // Show last 20 blocks
        try {
          // Do not render mitigated blocks in this legacy overlay.
          if (ob.mitigated) continue;

          const opacity = 0.25;
          const borderOpacity = 1;
          const color = ob.type === 'bullish' 
            ? `rgba(16, 185, 129, ${opacity})` 
            : `rgba(239, 68, 68, ${opacity})`;
          const borderColor = ob.type === 'bullish' 
            ? `rgba(16, 185, 129, ${borderOpacity})` 
            : `rgba(239, 68, 68, ${borderOpacity})`;

          // Swept blocks: only render the swept level line when available.
          if (ob.swept && ob.sweepPrice !== undefined) {
            const lineSeries = chart.addSeries(LineSeries, {
              color: borderColor,
              lineWidth: 2,
              lineStyle: 2, // dashed
              priceLineVisible: false,
              lastValueVisible: false,
            });

            lineSeries.setData([
              { time: ob.time as any, value: ob.sweepPrice },
              { time: lastTime as any, value: ob.sweepPrice },
            ]);

            orderBlocksRefs.current.push({ upper: lineSeries });
            continue;
          }
          
          // Find candles from OB time to current time
          const obIdx = candles.findIndex(c => c.time === ob.time);
          const candlesInRange = candles.slice(obIdx);
          
          // Create histogram series to fill the block area
          const fillSeries = chart.addSeries(HistogramSeries, {
            color,
            priceFormat: {
              type: 'price',
            },
            priceLineVisible: false,
            lastValueVisible: false,
            base: ob.low,
          });
          
          // Create border lines
          const lowerBorder = chart.addSeries(LineSeries, {
            color: borderColor,
            lineWidth: 2,
            priceLineVisible: false,
            lastValueVisible: false,
          });
          
          const upperBorder = chart.addSeries(LineSeries, {
            color: borderColor,
            lineWidth: 2,
            priceLineVisible: false,
            lastValueVisible: false,
          });
          
          // Fill the block with histogram bars
          const histogramData = candlesInRange.map(c => ({
            time: c.time as any,
            value: ob.high,
            color
          }));
          
          // Create border data extending to current time
          const borderData = [
            { time: ob.time as any, value: 0 },
            { time: lastTime as any, value: 0 },
          ];
          
          const lowerData = borderData.map(d => ({ ...d, value: ob.low }));
          const upperData = borderData.map(d => ({ ...d, value: ob.high }));
          
          fillSeries.setData(histogramData);
          lowerBorder.setData(lowerData);
          upperBorder.setData(upperData);
          
          orderBlocksRefs.current.push({ upper: upperBorder, lower: lowerBorder, fill: fillSeries });
        } catch (e) {}
      }
    }
  }, [chart, candles, orderBlocks, show]);

  return null;
}
