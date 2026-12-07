// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type {
  ISeriesPrimitive,
  SeriesAttachedParameter,
  IPrimitivePaneView,
  IPrimitivePaneRenderer,
  Time,
  IChartApi,
  ISeriesApi,
  SeriesType,
} from 'lightweight-charts';

export interface ManualTrade {
  id: string;
  symbol: string;
  timeframe: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  entryTime: number;
  closeTime?: number;
  outcome?: 'win' | 'loss' | 'manual';
  /** Whether the entry price has been reached by price action. Pending-entry
   *  trades should not evaluate SL/TP until this flag is true. */
  entryHit?: boolean;
}

type RequestUpdateCallback = () => void;

class TradeRenderer implements IPrimitivePaneRenderer {
  private _trades: ManualTrade[];
  private _series: ISeriesApi<SeriesType> | null;
  private _chart: IChartApi | null;
  private _currentTime: number;

  constructor(
    trades: ManualTrade[],
    series: ISeriesApi<SeriesType> | null,
    chart: IChartApi | null,
    currentTime: number,
  ) {
    this._trades = trades;
    this._series = series;
    this._chart = chart;
    this._currentTime = currentTime;
  }

  draw(target: any) {
    if (!this._series || !this._chart) return;

    target.useMediaCoordinateSpace((scope: any) => {
      const ctx: CanvasRenderingContext2D = scope.context;
      const chartWidth: number = scope.mediaSize.width;
      const timeScale = this._chart!.timeScale();

      for (const trade of this._trades) {
        const xStart = timeScale.timeToCoordinate(trade.entryTime as Time);
        if (xStart === null) continue;

        // The right edge: if trade is closed use closeTime; otherwise extend to current candle or chart edge
        let xEnd: number;
        if (trade.closeTime) {
          const xClose = timeScale.timeToCoordinate(trade.closeTime as Time);
          xEnd = xClose !== null ? xClose : chartWidth;
        } else {
          // Extend past the current candle by a small padding so the zone right edge is
          // clearly visible beyond the latest candle body.
          const ACTIVE_ZONE_RIGHT_PADDING = 20;
          const xCurrent = this._currentTime
            ? timeScale.timeToCoordinate(this._currentTime as Time)
            : null;
          // Guard: if xCurrent resolves to null (primitive re-hydrated before
          // _currentTime is set) OR the resulting xEnd would collapse to near
          // xStart (e.g. _currentTime ≈ entryTime on reload), fall back to
          // chartWidth so open trades always render a visible width.
          if (xCurrent !== null && xCurrent + ACTIVE_ZONE_RIGHT_PADDING > xStart + 20) {
            xEnd = xCurrent + ACTIVE_ZONE_RIGHT_PADDING;
          } else {
            xEnd = chartWidth;
          }
        }

        const yEntry = this._series!.priceToCoordinate(trade.entryPrice);
        const yTp = this._series!.priceToCoordinate(trade.tpPrice);
        const ySl = this._series!.priceToCoordinate(trade.slPrice);

        if (yEntry === null || yTp === null || ySl === null) continue;

        const rectX = Math.min(xStart, xEnd);
        const rectW = Math.max(1, Math.abs(xEnd - xStart));

        // Pending trades (entry not yet hit) use dashed, muted styling
        const tradePending = !trade.entryHit && !trade.outcome;

        // TP zone (green)
        const tpZoneTop = Math.min(yEntry, yTp);
        const tpZoneBottom = Math.max(yEntry, yTp);
        const tpZoneH = Math.max(1, tpZoneBottom - tpZoneTop);

        ctx.fillStyle = tradePending ? 'rgba(34, 197, 94, 0.06)' : 'rgba(34, 197, 94, 0.15)';
        ctx.fillRect(rectX, tpZoneTop, rectW, tpZoneH);
        ctx.strokeStyle = tradePending ? 'rgba(34, 197, 94, 0.3)' : 'rgba(34, 197, 94, 0.6)';
        ctx.lineWidth = 1;
        ctx.setLineDash(tradePending ? [4, 4] : []);
        ctx.strokeRect(rectX, tpZoneTop, rectW, tpZoneH);

        // SL zone (red)
        const slZoneTop = Math.min(yEntry, ySl);
        const slZoneBottom = Math.max(yEntry, ySl);
        const slZoneH = Math.max(1, slZoneBottom - slZoneTop);

        ctx.fillStyle = tradePending ? 'rgba(239, 68, 68, 0.06)' : 'rgba(239, 68, 68, 0.15)';
        ctx.fillRect(rectX, slZoneTop, rectW, slZoneH);
        ctx.strokeStyle = tradePending ? 'rgba(239, 68, 68, 0.3)' : 'rgba(239, 68, 68, 0.6)';
        ctx.lineWidth = 1;
        ctx.strokeRect(rectX, slZoneTop, rectW, slZoneH);
        ctx.setLineDash([]);

        // Entry line (white dashed)
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(rectX, yEntry);
        ctx.lineTo(rectX + rectW, yEntry);
        ctx.stroke();
        ctx.setLineDash([]);

        // Labels
        ctx.font = 'bold 10px sans-serif';

        // TP label with % gain
        const risk = Math.abs(trade.entryPrice - trade.slPrice);
        const reward = Math.abs(trade.tpPrice - trade.entryPrice);
        const tpPct = trade.entryPrice > 0 ? (reward / trade.entryPrice) * 100 : 0;
        const tpPctSign = trade.direction === 'LONG' ? '+' : '-';
        const tpLabel = `TP ${trade.tpPrice}  ${tpPctSign}${tpPct.toFixed(2)}%`;
        const tpLabelY = tpZoneTop + 12;
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(rectX + 2, tpLabelY - 10, ctx.measureText(tpLabel).width + 6, 13);
        ctx.fillStyle = '#22c55e';
        ctx.fillText(tpLabel, rectX + 5, tpLabelY);

        // SL label
        const slLabel = `SL ${trade.slPrice}`;
        const slLabelY = slZoneBottom - 3;
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(rectX + 2, slLabelY - 10, ctx.measureText(slLabel).width + 6, 13);
        ctx.fillStyle = '#ef4444';
        ctx.fillText(slLabel, rectX + 5, slLabelY);

        // Direction label at entry – placed near the right edge of the box so it
        // doesn't overlap the candles that are anchored to the left (activation) edge.
        const rr = risk > 0 ? (reward / risk).toFixed(1) : '—';
        const isPending = !trade.entryHit && !trade.outcome;
        const dirLabel = `${isPending ? '⏳ ' : ''}${trade.direction} @ ${trade.entryPrice}  R/R ${rr}${isPending ? '  (Pending)' : ''}`;
        const dirLabelW = ctx.measureText(dirLabel).width + 6;
        const dirLabelX = Math.max(rectX + 2, rectX + rectW - dirLabelW - 4);
        ctx.fillStyle = 'rgba(0,0,0,0.75)';
        ctx.fillRect(dirLabelX, yEntry - 14, dirLabelW, 13);
        ctx.fillStyle = trade.outcome === 'win' ? '#22c55e' : trade.outcome === 'loss' ? '#ef4444' : trade.outcome === 'manual' ? '#a78bfa' : isPending ? '#facc15' : '#ffffff';
        ctx.fillText(dirLabel, dirLabelX + 3, yEntry - 3);
      }
    });
  }
}

class TradePaneView implements IPrimitivePaneView {
  private _source: TradePrimitive;

  constructor(source: TradePrimitive) {
    this._source = source;
  }

  renderer(): IPrimitivePaneRenderer {
    return new TradeRenderer(
      this._source.trades,
      this._source.series,
      this._source.chart,
      this._source.currentTime,
    );
  }

  zOrder(): 'top' {
    return 'top';
  }
}

export class TradePrimitive implements ISeriesPrimitive<Time> {
  trades: ManualTrade[] = [];
  series: ISeriesApi<SeriesType> | null = null;
  chart: IChartApi | null = null;
  currentTime: number = 0;

  private _paneViews: TradePaneView[];
  private _requestUpdate?: RequestUpdateCallback;

  constructor(trades: ManualTrade[], currentTime: number) {
    this.trades = trades;
    this.currentTime = currentTime;
    this._paneViews = [new TradePaneView(this)];
  }

  attached(param: SeriesAttachedParameter<Time>) {
    this.series = param.series as unknown as ISeriesApi<SeriesType>;
    this.chart = param.chart as unknown as IChartApi;
    this._requestUpdate = param.requestUpdate;
  }

  detached() {
    this.series = null;
    this.chart = null;
    this._requestUpdate = undefined;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this._paneViews;
  }

  update(trades: ManualTrade[], currentTime: number) {
    this.trades = trades;
    this.currentTime = currentTime;
    this._requestUpdate?.();
  }
}
