// Brush (B): paints the foreground colour on the active pixel layer, with size and/or opacity
// following pen pressure. The Eraser (E, ./eraser.ts) is the same tool in erase mode. Strokes go
// through `state/actions/paint` (live preview on the next frame, one history step per stroke).
//
// `[` / `]` step the size of whichever paint tool is active (`stepBrushSize`); the canvas view
// binds them, because tool modules must not import the shortcut table (import cycle).

import { parseHex } from '../core/color/convert';
import type { BrushMode, BrushShape, Rgb8 } from '../core/brush/dabs';
import { beginStroke, cancelStroke, endStroke, isStroking, strokeTo } from '../state/actions/paint';
import type { Tool, ToolContext, ToolOption, ToolOptionValues, ToolPointer } from './types';

export const MIN_BRUSH_SIZE = 1;
export const MAX_BRUSH_SIZE = 2500;

/** Tools whose `size` option `[` / `]` step. */
export const PAINT_TOOL_IDS: readonly string[] = ['brush', 'eraser'];

const SHAPE_CHOICES: readonly { value: BrushShape; label: string }[] = [
  { value: 'round', label: 'Round' },
  { value: 'soft-round', label: 'Soft Round' },
  { value: 'hard-round', label: 'Hard Round' },
  { value: 'square', label: 'Square' },
];

export function paintBrushShape(options: ToolOptionValues): BrushShape {
  return SHAPE_CHOICES.find(({ value }) => value === options.shape)?.value ?? 'round';
}

/** Size bands (upper bound, step) for `[` / `]`, as in Photoshop: 1 px up to 10, 10 up to 100… */
const SIZE_STEPS: readonly (readonly [number, number])[] = [
  [10, 1],
  [100, 10],
  [200, 25],
  [300, 50],
  [1000, 100],
  [Infinity, 250],
];

/**
 * The next size up (`direction` 1) or down (-1): snapped to the step grid of the band the size
 * moves through, clamped to 1–2500 px. E.g. 9 → 10 → 20, 100 → 125, 125 → 100, 10 → 9.
 */
export function stepBrushSize(size: number, direction: 1 | -1): number {
  if (direction > 0) {
    const step = SIZE_STEPS.find(([upper]) => size < upper)![1];
    return Math.min(MAX_BRUSH_SIZE, Math.floor(size / step) * step + step);
  }
  const step = SIZE_STEPS.find(([upper]) => size <= upper)![1];
  return Math.max(MIN_BRUSH_SIZE, Math.ceil(size / step) * step - step);
}

/** Options shared by Brush and Eraser (percentages are stored as 0–100). */
export function paintOptionsSchema(): ToolOption[] {
  return [
    { type: 'select', key: 'shape', label: 'Shape', choices: SHAPE_CHOICES, default: 'round' },
    {
      type: 'number',
      key: 'size',
      label: 'Size',
      min: MIN_BRUSH_SIZE,
      max: MAX_BRUSH_SIZE,
      step: 1,
      unit: 'px',
      default: 30,
    },
    {
      type: 'number',
      key: 'hardness',
      label: 'Hardness',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      default: 100,
    },
    {
      type: 'number',
      key: 'opacity',
      label: 'Opacity',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      default: 100,
    },
    {
      type: 'number',
      key: 'flow',
      label: 'Flow',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      default: 100,
    },
    { type: 'toggle', key: 'pressureSize', label: 'Pressure Size', default: false },
    { type: 'toggle', key: 'pressureOpacity', label: 'Pressure Opacity', default: false },
  ];
}

export function paintBrushSize(options: ToolOptionValues): number {
  return Number(options.size) || 30;
}

function percent(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(1, Math.max(0, n / 100));
}

function colourOf(hex: string): Rgb8 {
  const rgb = parseHex(hex);
  return rgb ? [rgb.r, rgb.g, rgb.b] : [0, 0, 0];
}

function point(p: ToolPointer) {
  return { x: p.docX, y: p.docY, pressure: p.pressure };
}

export interface PaintToolConfig {
  id: string;
  label: string;
  key: string;
  icon: string;
  cursor: string;
  mode: BrushMode;
}

/** A Brush-like tool: one stroke per primary-button (or pen/touch) gesture. */
export function createPaintTool({ id, label, key, icon, cursor, mode }: PaintToolConfig): Tool {
  /** Pointer of the stroke in progress (strokes are owned by `paint.ts`, one at a time). */
  let pointerId: number | null = null;

  const finish = () => {
    if (pointerId === null) return;
    pointerId = null;
    if (isStroking()) void endStroke();
  };

  return {
    id,
    label,
    shortcut: { keys: key, context: 'canvas' },
    cursor,
    icon,
    optionsSchema: paintOptionsSchema(),
    onDeactivate: finish,
    onPointerDown(p: ToolPointer, ctx: ToolContext) {
      if (p.pointerType === 'mouse' && (p.buttons & 1) === 0) return;
      if (pointerId !== null) cancelStroke();
      const { options } = ctx;
      const started = beginStroke({
        renderer: ctx.renderer,
        mode,
        color: colourOf(ctx.colors.fg),
        store: ctx.actions.store,
        brush: {
          size: paintBrushSize(options),
          shape: paintBrushShape(options),
          hardness: percent(options.hardness, 100),
          opacity: percent(options.opacity, 100),
          flow: percent(options.flow, 100),
          pressureSize: options.pressureSize === true,
          pressureOpacity: options.pressureOpacity === true,
        },
      });
      if (!started) return;
      pointerId = p.pointerId;
      strokeTo([point(p)]);
    },
    onPointerMove(p: ToolPointer) {
      if (pointerId === null || p.pointerId !== pointerId) return;
      strokeTo([point(p)]);
    },
    onPointerUp(p: ToolPointer) {
      // The up event repeats the last position (a pen reports pressure 0 there): no new sample.
      if (p.pointerId === pointerId) finish();
    },
  };
}

export const tool: Tool = createPaintTool({
  id: 'brush',
  label: 'Brush',
  key: 'B',
  icon: 'brush',
  cursor: 'var(--brush-cursor, crosshair)',
  mode: 'paint',
});
