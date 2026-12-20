// Gradient (G, group `gradient`, shared with the Paint Bucket; Shift+G cycles): a drag from the
// start to the end point (document px) fills the selection, or the whole layer/mask without one,
// with a linear or radial gradient through `applyGradient` (state/actions/fill.ts): one
// undoable `Gradient` step per drag, masks get grey, locked/hidden targets refuse and in Quick
// Mask the drag paints the Quick Mask buffer (grey levels, PRD §2.6).
//
// While dragging, the selection overlay shows the start→end line (a two-point path preview);
// pixels change only on release. Shift constrains the line to 45° steps
// (`constrainGradientEnd`); Escape cancels the drag. A drag that ends on its start point
// applies nothing.

import type { BlendMode } from '../core/document/types';
import {
  constrainGradientEnd,
  type GradientColors,
  type GradientPoint,
  type GradientShape,
} from '../core/fill/gradient';
import { setSelectionPreview } from '../render/passes/selection.pass';
import { applyGradient } from '../state/actions/fill';
import { clearSnapDragLines, snapDragPoints } from './shared/snapping';
import type { Tool, ToolContext, ToolOption, ToolOptionValues, ToolPointer } from './types';

const BLEND_MODE_CHOICES: readonly { value: BlendMode; label: string }[] = [
  { value: 'normal', label: 'Normal' },
  { value: 'darken', label: 'Darken' },
  { value: 'multiply', label: 'Multiply' },
  { value: 'color-burn', label: 'Color Burn' },
  { value: 'lighten', label: 'Lighten' },
  { value: 'screen', label: 'Screen' },
  { value: 'color-dodge', label: 'Color Dodge' },
  { value: 'overlay', label: 'Overlay' },
  { value: 'soft-light', label: 'Soft Light' },
  { value: 'hard-light', label: 'Hard Light' },
  { value: 'difference', label: 'Difference' },
  { value: 'exclusion', label: 'Exclusion' },
];

const OPTIONS: readonly ToolOption[] = [
  {
    type: 'select',
    key: 'shape',
    label: 'Shape',
    choices: [
      { value: 'linear', label: 'Linear' },
      { value: 'radial', label: 'Radial' },
    ],
    default: 'linear',
  },
  {
    type: 'select',
    key: 'colors',
    label: 'Colours',
    choices: [
      { value: 'fg-bg', label: 'Foreground to Background' },
      { value: 'fg-transparent', label: 'Foreground to Transparent' },
    ],
    default: 'fg-bg',
  },
  { type: 'toggle', key: 'reverse', label: 'Reverse', default: false },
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
    type: 'select',
    key: 'blendMode',
    label: 'Mode',
    choices: BLEND_MODE_CHOICES,
    default: 'normal',
  },
];

interface Drag {
  pointerId: number;
  start: GradientPoint;
}

/** The drag's end point: the pointer, constrained to 45° steps while Shift is held. */
export function gradientEnd(start: GradientPoint, p: ToolPointer): GradientPoint {
  const end = { x: p.docX, y: p.docY };
  return p.shiftKey ? constrainGradientEnd(start, end) : end;
}

/** Both endpoints after snapping; the fixed start is evaluated too so its snap line stays visible. */
function snappedEndpoints(
  ctx: ToolContext,
  start: GradientPoint,
  p: ToolPointer,
): { start: GradientPoint; end: GradientPoint } {
  const [snappedStart, snappedEnd] = snapDragPoints(ctx, [start, gradientEnd(start, p)]);
  return {
    start: { x: snappedStart!.x, y: snappedStart!.y },
    end: { x: snappedEnd!.x, y: snappedEnd!.y },
  };
}

function optionValues(options: ToolOptionValues) {
  const shape: GradientShape = options.shape === 'radial' ? 'radial' : 'linear';
  const colors: GradientColors = options.colors === 'fg-transparent' ? 'fg-transparent' : 'fg-bg';
  const mode = BLEND_MODE_CHOICES.find((c) => c.value === options.blendMode)?.value ?? 'normal';
  const raw = typeof options.opacity === 'number' ? options.opacity : 100;
  return {
    shape,
    colors,
    reverse: options.reverse === true,
    opacity: Math.min(1, Math.max(0, raw / 100)),
    blendMode: mode,
  };
}

function createGradientTool(): Tool {
  let drag: Drag | null = null;

  function cancel(): void {
    drag = null;
    clearSnapDragLines();
    setSelectionPreview(null);
  }

  function preview(start: GradientPoint, end: GradientPoint): void {
    setSelectionPreview({ shape: 'path', points: [start, end], closed: false, replaces: false });
  }

  return {
    id: 'gradient',
    label: 'Gradient',
    shortcut: { keys: 'G', context: 'canvas' },
    group: 'gradient',
    cursor: 'crosshair',
    icon: 'gradient',
    optionsSchema: OPTIONS,
    onDeactivate: cancel,
    onPointerDown(p, ctx) {
      if (drag) return;
      const [start] = snapDragPoints(ctx, [{ x: p.docX, y: p.docY }]);
      drag = { pointerId: p.pointerId, start: { x: start!.x, y: start!.y } };
    },
    onPointerMove(p, ctx) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      const points = snappedEndpoints(ctx, drag.start, p);
      preview(points.start, points.end);
    },
    onPointerUp(p, ctx) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      const { start, end } = snappedEndpoints(ctx, drag.start, p);
      cancel();
      if (start.x === end.x && start.y === end.y) return;
      void applyGradient({ ...optionValues(ctx.options), start, end }, ctx.actions.store);
    },
    onKey(e) {
      if (e.key !== 'Escape' || !drag) return false;
      cancel();
      return true;
    },
  };
}

export const tool: Tool = createGradientTool();
