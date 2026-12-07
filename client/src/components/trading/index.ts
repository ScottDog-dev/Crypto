// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
export { TradingPanel } from './TradingPanel';
export { BacktestPanel } from './BacktestPanel';
export { BacktestResults } from './BacktestResults';
export { BotConfiguration } from './BotConfiguration';
export { AlertsPanel } from './AlertsPanel';
export { TradeEntryPanel } from './TradeEntryPanel';
export { PositionTrackerPanel } from './PositionTrackerPanel';
export { TradeHistoryPanel } from './TradeHistoryPanel';
export { StrategyGeneratorPanel } from './StrategyGeneratorPanel';
export { BacktestResultsPanel } from './BacktestResultsPanel';

// Phase 5: New extracted components
export { ReplayModeControls } from './ReplayModeControls';
export { VideoSequencePlayer } from './VideoSequencePlayer';
export { ActionButtonsToolbar } from './ActionButtonsToolbar';

// Phase 6 Priority 2: UI Panel Components
export { ExchangeStatusPopover } from './ExchangeStatusPopover';

export type { TradeSetup } from './TradeEntryPanel';
export type { Position } from './PositionTrackerPanel';
export type { CompletedTrade } from './TradeHistoryPanel';

// Phase 5: New component types
export type { ReplayModeControlsProps } from './ReplayModeControls';
export type { VideoSequencePlayerProps, MarketState, VideoPhase } from './VideoSequencePlayer';
export type { ActionButtonsToolbarProps } from './ActionButtonsToolbar';
