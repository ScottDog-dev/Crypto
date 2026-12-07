// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type { FibLevel } from '@/lib/elliottWave/fibCalculator';
import type { Drawing, ChartDrawingTool } from '@/types/drawing';
import { WaveStatusPanels } from '@/components/elliottWave/WaveStatusPanels';
import { WaveFibLayers } from '@/components/elliottWave/WaveFibLayers';
import { WaveClickOverlay } from '@/components/elliottWave/WaveClickOverlay';
import { FullscreenDrawingLayer } from '@/components/drawings/FullscreenDrawingLayer';

interface WaveOverlayStackProps {
  elliottWave: {
    isComplete: boolean;
    isValid: boolean;
    isDrawing: boolean;
    isActive: boolean;
    validationErrors: string[];
    fibProjections: FibLevel[];
    invalidationLevels: FibLevel[];
    reset: () => void;
    deactivateMode: () => void;
  };
  activeTool: ChartDrawingTool;
  onDeactivateTool: () => void;

  selectedWaveId: string | null;
  selectedWaveFibs: FibLevel[];
  futurePredictionLines: FibLevel[];
  chartViewVersion: number;
  drawings: Drawing[];
  chart: any;
  candleSeries: any;
  chartContainerRef?: React.RefObject<HTMLDivElement>;
  onDeselectWave: () => void;
  onWaveClick: (waveId: string, event: React.MouseEvent) => void;

  tempDrawing: { points: { time: number; price: number; snapType?: 'high' | 'low' | 'none' }[] } | null;
  quickMenuPosition: { x: number; y: number } | null;
  selectedDrawingId: string | null;
  onOpenDrawingSettings: () => void;
  onOpenDrawingAlerts?: () => void;
  onMoveDrawing?: () => void;
  onDeleteDrawing: () => void;
  onCloseQuickMenu: () => void;
  /** The timeframe currently shown on the chart. */
  currentTimeframe?: string;
  /** Timeframe of the currently selected drawing (populated when from a higher TF). */
  selectedDrawingTimeframe?: string;
}

export function WaveOverlayStack({
  elliottWave,
  activeTool,
  onDeactivateTool,
  selectedWaveId,
  selectedWaveFibs,
  futurePredictionLines,
  chartViewVersion,
  drawings,
  chart,
  candleSeries,
  chartContainerRef,
  onDeselectWave,
  onWaveClick,
  tempDrawing,
  quickMenuPosition,
  selectedDrawingId,
  onOpenDrawingSettings,
  onOpenDrawingAlerts,
  onMoveDrawing,
  onDeleteDrawing,
  onCloseQuickMenu,
  currentTimeframe,
  selectedDrawingTimeframe,
}: WaveOverlayStackProps) {
  return (
    <>
      <WaveStatusPanels
        isComplete={elliottWave.isComplete}
        isValid={elliottWave.isValid}
        isDrawing={elliottWave.isDrawing}
        validationErrors={elliottWave.validationErrors}
        onReset={elliottWave.reset}
        onCancel={() => {
          elliottWave.deactivateMode();
          onDeactivateTool();
        }}
        onDeleteInvalid={() => {
          elliottWave.deactivateMode();
          onDeactivateTool();
        }}
      />

      <WaveFibLayers
        activeTool={activeTool}
        isActive={elliottWave.isActive}
        fibProjections={elliottWave.fibProjections}
        invalidationLevels={elliottWave.invalidationLevels}
        selectedWaveId={selectedWaveId}
        selectedWaveFibs={selectedWaveFibs}
        futurePredictionLines={futurePredictionLines}
        chart={chart}
        candleSeries={candleSeries}
      />

      <WaveClickOverlay
        chartViewVersion={chartViewVersion}
        drawings={drawings}
        chart={chart}
        candleSeries={candleSeries}
        selectedWaveId={selectedWaveId}
        activeTool={activeTool}
        onDeselect={onDeselectWave}
        onWaveClick={onWaveClick}
      />

      <FullscreenDrawingLayer
        tempDrawing={tempDrawing}
        activeTool={activeTool}
        chart={chart}
        candleSeries={candleSeries}
        chartContainerRef={chartContainerRef ?? { current: null }}
        quickMenuPosition={quickMenuPosition}
        selectedDrawingId={selectedDrawingId}
        onSettings={onOpenDrawingSettings}
        onAlert={onOpenDrawingAlerts}
        onMove={onMoveDrawing}
        onDelete={onDeleteDrawing}
        onCloseQuickMenu={onCloseQuickMenu}
        currentTimeframe={currentTimeframe}
        selectedDrawingTimeframe={selectedDrawingTimeframe}
      />
    </>
  );
}
