// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Hooks index - Re-export all custom hooks
 * Phase 2: State Management Hooks
 */

// Phase 2: State Management Hooks
export * from './useStrategySettings';
export * from './useBacktestSettings';
export * from './useReplayMode';
export * from './useChartSettings';

// Phase 6 Priority 4: Final Cleanup Hooks
export * from './useCVDSettings';
export * from './useChartControls';
export * from './useAIAnalysis';
export * from './useIndicatorCalculations';
export * from './usePanelState';

// Existing hooks
export * from './useTradingState';
export * from './useModalState';
export * from './useIndicatorState';
export * from './useDrawingState';
export * from './useDrawingsPersistence';
export * from './useSettingsPersistence';

// Divergence scanner
export * from './useDivergenceScanner';
export * from './useMultiTimeframeDivergenceScanner';
