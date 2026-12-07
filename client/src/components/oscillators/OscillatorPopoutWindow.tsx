// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { ReactNode, useState, useMemo } from 'react';
import { GripHorizontal, X, Maximize2, Minimize2 } from 'lucide-react';
import { useDraggable } from '@/hooks/useDraggable';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface OscillatorPopoutWindowProps {
  oscillatorType: 'rsi' | 'macd' | 'volume';
  title: string;
  isOpen: boolean;
  onClose: () => void;
  children: ReactNode;
  storageKey?: string;
  defaultSize?: { width: number; height: number };
}

// Full-width mode constants
const FULL_WIDTH_PERCENTAGE = 0.9; // 90% of screen width
const FULL_WIDTH_LEFT_MARGIN = '5%'; // Center with 5% margin on each side

export function OscillatorPopoutWindow({
  oscillatorType,
  title,
  isOpen,
  onClose,
  children,
  storageKey = `oscillator-${oscillatorType}-position`,
  defaultSize = { width: 400, height: 200 },
}: OscillatorPopoutWindowProps) {
  // Width toggle state - half-width or full-width
  // Load from localStorage if available
  const widthStorageKey = `oscillator-${oscillatorType}-width`;
  const [isFullWidth, setIsFullWidth] = useState(() => {
    try {
      const saved = localStorage.getItem(widthStorageKey);
      return saved ? JSON.parse(saved) : false;
    } catch {
      return false;
    }
  });
  
  // Save width preference to localStorage
  const toggleWidth = () => {
    const newValue = !isFullWidth;
    setIsFullWidth(newValue);
    try {
      localStorage.setItem(widthStorageKey, JSON.stringify(newValue));
    } catch (e) {
      console.warn('Failed to save width preference:', e);
    }
  };
  
  // Calculate default position - offset each oscillator type
  const getDefaultPosition = () => {
    const baseX = window.innerWidth / 2 - defaultSize.width / 2;
    const baseY = 100;
    
    // Offset each oscillator type so they don't stack on top of each other
    const offset = oscillatorType === 'rsi' ? 0 : oscillatorType === 'macd' ? 30 : 60;
    
    return {
      x: baseX + offset,
      y: baseY + offset,
    };
  };

  const { position, isDragging, dragHandleProps } = useDraggable({
    initialPosition: getDefaultPosition(),
    storageKey,
  });

  if (!isOpen) return null;
  
  // Memoize width calculation to avoid unnecessary recalculations
  const actualWidth = useMemo(() => {
    return isFullWidth ? window.innerWidth * FULL_WIDTH_PERCENTAGE : defaultSize.width;
  }, [isFullWidth, defaultSize.width]);

  return (
    <div
      data-draggable // Marker for useDraggable hook to find the draggable element
      className={cn(
        "fixed z-50 select-none shadow-2xl",
        isDragging && "opacity-90"
      )}
      style={{
        left: isFullWidth ? FULL_WIDTH_LEFT_MARGIN : `${position.x}px`,
        top: `${position.y}px`,
        width: `${actualWidth}px`,
      }}
    >
      {/* Draggable Title Bar */}
      <div
        {...dragHandleProps}
        className="flex items-center justify-between bg-slate-800/95 backdrop-blur-sm border border-slate-700 border-b-0 rounded-t-lg px-3 py-2 cursor-grab active:cursor-grabbing"
      >
        <div className="flex items-center gap-2">
          <GripHorizontal className="h-4 w-4 text-slate-400" />
          <span className="text-sm font-semibold text-white">{title}</span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleWidth}
            className="h-6 px-2 text-xs text-slate-300 hover:text-white hover:bg-slate-700"
            title={isFullWidth ? "Half Width" : "Full Width"}
          >
            {isFullWidth ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="h-6 px-2 text-xs text-slate-300 hover:text-white hover:bg-slate-700"
          >
            Dock
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="h-6 w-6 text-slate-400 hover:text-white hover:bg-slate-700"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Window Content */}
      <div
        className="bg-slate-900/95 backdrop-blur-sm border-l border-r border-b border-slate-700 rounded-b-lg overflow-hidden"
        style={{ height: `${defaultSize.height}px` }}
      >
        {children}
      </div>
    </div>
  );
}
