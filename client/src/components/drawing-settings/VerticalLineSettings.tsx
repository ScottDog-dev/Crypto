// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { resolveDrawingColor } from '@/constants/drawingColors';
import { ColorPicker } from './shared/ColorPicker';
import { OpacitySlider } from './shared/OpacitySlider';
import { LineWidthSelector } from './shared/LineWidthSelector';
import { LineStyleSelector } from './shared/LineStyleSelector';

interface VerticalLineSettingsProps {
  drawing: any;
  onUpdate: (updates: any) => void;
}

export function VerticalLineSettings({ drawing, onUpdate }: VerticalLineSettingsProps) {
  const color = resolveDrawingColor(drawing.style);
  const opacity = drawing.style?.opacity ?? 1;
  const lineWidth = drawing.style?.lineWidth || 1;
  const lineStyle = drawing.style?.lineStyle || 'solid';

  const handleUpdate = (styleUpdates: any) => {
    onUpdate({ style: { ...drawing.style, ...styleUpdates } });
  };

  return (
    <div className="space-y-4 p-4 bg-slate-900 rounded-lg">
      {/* Color */}
      <div className="flex items-center gap-3">
        <span className="text-xs text-slate-400 w-16">Color:</span>
        <ColorPicker
          color={color}
          onChange={(c) => handleUpdate({ color: c })}
        />
      </div>

      {/* Opacity */}
      <OpacitySlider
        value={opacity}
        onChange={(val) => handleUpdate({ opacity: val })}
        label="Opacity"
      />

      {/* Line Width */}
      <LineWidthSelector
        value={lineWidth}
        onChange={(w) => handleUpdate({ lineWidth: w })}
      />

      {/* Line Style */}
      <LineStyleSelector
        value={lineStyle}
        onChange={(style) => handleUpdate({ lineStyle: style })}
      />
    </div>
  );
}
