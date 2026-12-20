// Rectangular Marquee (M) and, through `createMarqueeTool('ellipse')` in ./marqueeEllipse.ts, the
// Elliptical Marquee: both live in the `marquee` group, Shift+M cycles between them.
//
// A drag selects a rectangle (or the ellipse inscribed in it) snapped to the document pixel
// grid; the release combines it into the selection through `state/actions/selection` (feather
// first, then New/Add/Subtract/Intersect), one history step per drag. While dragging, the shape's
// outline is shown as marching ants by the selection overlay pass.
//
// Modifiers (Photoshop semantics):
// - At drag start, when a selection exists: Shift = Add, Alt = Subtract, Shift+Alt = Intersect
//   (overriding the mode option). Without a selection, Shift/Alt at drag start already act as the
//   drag modifiers below.
// - During the drag: Shift constrains to a square/circle, Alt draws from the centre. A key that
//   picked the mode at drag start only starts acting as a drag modifier after it has been
//   released and pressed again (Photoshop's rule).
// - Style: Normal; Fixed Ratio (w:h, the drag sets the size); Fixed Size (w×h px, the shape
//   follows the pointer with its top-left corner, or its centre with Alt, and a click places it).
// - A click without a drag (zero-area shape) in New mode deselects; in other modes it does
//   nothing. Escape cancels a drag (through `onKey`, once the canvas view routes tool keys).

import type { Rect } from '../core/document/types';
import { rasterizeEllipse, rasterizeRect } from '../core/selection/rasterize';
import {
  MAX_FEATHER_RADIUS,
  selectionFromAlpha,
  type SelectionMode,
} from '../core/selection/selection';
import { setSelectionPreview } from '../render/passes/selection.pass';
import {
  activeSelection,
  applySelectionShape,
  canModifySelection,
  deselect,
  isQuickMaskState,
} from '../state/actions/selection';
import { getAppStore, type AppStore } from '../state/store';
import { clearSnapDragLines, snapDragPoint } from './shared/snapping';
import type { Tool, ToolContext, ToolOption, ToolOptionValues, ToolPointer } from './types';

export type MarqueeShape = 'rect' | 'ellipse';

export type MarqueeStyle = 'normal' | 'ratio' | 'size';

/** Options of both marquee tools (`antiAlias` only on the ellipse). */
export function marqueeOptionsSchema(shape: MarqueeShape): ToolOption[] {
  const options: ToolOption[] = [
    {
      type: 'select',
      key: 'mode',
      label: 'Mode',
      choices: [
        { value: 'new', label: 'New' },
        { value: 'add', label: 'Add' },
        { value: 'subtract', label: 'Subtract' },
        { value: 'intersect', label: 'Intersect' },
      ],
      default: 'new',
    },
    {
      type: 'number',
      key: 'feather',
      label: 'Feather',
      min: 0,
      max: MAX_FEATHER_RADIUS,
      step: 1,
      unit: 'px',
      default: 0,
    },
  ];
  if (shape === 'ellipse') {
    options.push({ type: 'toggle', key: 'antiAlias', label: 'Anti-alias', default: true });
  }
  options.push(
    {
      type: 'select',
      key: 'style',
      label: 'Style',
      choices: [
        { value: 'normal', label: 'Normal' },
        { value: 'ratio', label: 'Fixed Ratio' },
        { value: 'size', label: 'Fixed Size' },
      ],
      default: 'normal',
    },
    {
      type: 'number',
      key: 'ratioWidth',
      label: 'W',
      min: 0.01,
      max: 1000,
      step: 0.01,
      decimals: 2,
      default: 1,
    },
    {
      type: 'number',
      key: 'ratioHeight',
      label: 'H',
      min: 0.01,
      max: 1000,
      step: 0.01,
      decimals: 2,
      default: 1,
    },
    {
      type: 'number',
      key: 'sizeWidth',
      label: 'Width',
      min: 1,
      max: 16384,
      step: 1,
      unit: 'px',
      default: 64,
    },
    {
      type: 'number',
      key: 'sizeHeight',
      label: 'Height',
      min: 1,
      max: 16384,
      step: 1,
      unit: 'px',
      default: 64,
    },
  );
  return options;
}

export interface MarqueeGeometry {
  style: MarqueeStyle;
  ratioWidth: number;
  ratioHeight: number;
  sizeWidth: number;
  sizeHeight: number;
  /** Shift during the drag: square / circle (Normal style only). */
  constrain: boolean;
  /** Alt during the drag: the start point is the centre. */
  fromCentre: boolean;
}

interface Point {
  x: number;
  y: number;
}

function signOf(v: number): number {
  return v < 0 ? -1 : 1;
}

/**
 * The marquee rectangle (document px, non-negative size, whole pixels) for a drag from `start`
 * to `current` (both already snapped to whole pixels).
 */
export function marqueeRect(start: Point, current: Point, g: MarqueeGeometry): Rect {
  if (g.style === 'size') {
    const w = Math.max(1, Math.round(g.sizeWidth));
    const h = Math.max(1, Math.round(g.sizeHeight));
    const x = g.fromCentre ? current.x - Math.floor(w / 2) : current.x;
    const y = g.fromCentre ? current.y - Math.floor(h / 2) : current.y;
    return { x, y, width: w, height: h };
  }
  let dx = current.x - start.x;
  let dy = current.y - start.y;
  if (g.style === 'ratio') {
    const s = Math.max(Math.abs(dx) / g.ratioWidth, Math.abs(dy) / g.ratioHeight);
    dx = signOf(dx) * Math.round(s * g.ratioWidth);
    dy = signOf(dy) * Math.round(s * g.ratioHeight);
  } else if (g.constrain) {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    dx = signOf(dx) * s;
    dy = signOf(dy) * s;
  }
  const x0 = g.fromCentre ? start.x - dx : start.x;
  const y0 = g.fromCentre ? start.y - dy : start.y;
  const x1 = start.x + dx;
  const y1 = start.y + dy;
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    width: Math.abs(x1 - x0),
    height: Math.abs(y1 - y0),
  };
}

/**
 * The mode a drag uses: modifiers at drag start override the option when a selection exists.
 * `hasSelection` is the document's selection; in Quick Mask the buffer (read as a selection)
 * decides instead, since that is what the drag edits.
 */
export function marqueeMode(
  option: SelectionMode,
  shiftKey: boolean,
  altKey: boolean,
  hasSelection: boolean,
  store: AppStore = getAppStore(),
): { mode: SelectionMode; usedShift: boolean; usedAlt: boolean } {
  const state = store.getState();
  const selected = isQuickMaskState(state) ? canModifySelection(state) : hasSelection;
  if (selected && (shiftKey || altKey)) {
    const mode: SelectionMode = shiftKey && altKey ? 'intersect' : shiftKey ? 'add' : 'subtract';
    return { mode, usedShift: shiftKey, usedAlt: altKey };
  }
  return { mode: option, usedShift: false, usedAlt: false };
}

interface Drag {
  pointerId: number;
  start: Point;
  mode: SelectionMode;
  /** Modifier keys that picked the mode and have not been released since. */
  latchShift: boolean;
  latchAlt: boolean;
}

/**
 * The pointer as a marquee coordinate: snapped axes land exactly on their target, unsnapped
 * axes keep the tool's whole-document-pixel grid (the snap threshold is evaluated before rounding,
 * so six screen pixels mean the same thing at every zoom).
 */
function snappedPixel(ctx: ToolContext, p: ToolPointer): Point {
  const snapped = snapDragPoint(ctx, { x: p.docX, y: p.docY });
  return {
    x: snapped.targetX ? snapped.x : Math.round(snapped.x),
    y: snapped.targetY ? snapped.y : Math.round(snapped.y),
  };
}

function geometry(options: ToolOptionValues, constrain: boolean, fromCentre: boolean) {
  const style = String(options.style);
  return {
    style: style === 'ratio' || style === 'size' ? style : 'normal',
    ratioWidth: Number(options.ratioWidth) || 1,
    ratioHeight: Number(options.ratioHeight) || 1,
    sizeWidth: Number(options.sizeWidth) || 1,
    sizeHeight: Number(options.sizeHeight) || 1,
    constrain,
    fromCentre,
  } satisfies MarqueeGeometry;
}

export const MARQUEE_LABELS: Record<MarqueeShape, string> = {
  rect: 'Rectangular Marquee',
  ellipse: 'Elliptical Marquee',
};

/** Builds one of the two marquee tools. */
export function createMarqueeTool(shape: MarqueeShape): Tool {
  let drag: Drag | null = null;

  function rectFor(p: ToolPointer, ctx: ToolContext): Rect | null {
    if (!drag) return null;
    if (drag.latchShift && !p.shiftKey) drag.latchShift = false;
    if (drag.latchAlt && !p.altKey) drag.latchAlt = false;
    const constrain = p.shiftKey && !drag.latchShift;
    const fromCentre = p.altKey && !drag.latchAlt;
    return marqueeRect(
      drag.start,
      snappedPixel(ctx, p),
      geometry(ctx.options, constrain, fromCentre),
    );
  }

  function cancel(): void {
    drag = null;
    clearSnapDragLines();
    setSelectionPreview(null);
  }

  return {
    id: shape === 'rect' ? 'marquee-rect' : 'marquee-ellipse',
    label: MARQUEE_LABELS[shape],
    shortcut: { keys: 'M', context: 'canvas' },
    group: 'marquee',
    cursor: 'crosshair',
    icon: shape === 'rect' ? 'marquee-rect' : 'marquee-ellipse',
    optionsSchema: marqueeOptionsSchema(shape),
    onDeactivate: cancel,
    onPointerDown(p, ctx) {
      const option = String(ctx.options.mode) as SelectionMode;
      const picked = marqueeMode(
        ['new', 'add', 'subtract', 'intersect'].includes(option) ? option : 'new',
        p.shiftKey,
        p.altKey,
        activeSelection(ctx.doc) !== null,
        ctx.actions.store,
      );
      const start = snappedPixel(ctx, p);
      drag = {
        pointerId: p.pointerId,
        start,
        mode: picked.mode,
        latchShift: picked.usedShift,
        latchAlt: picked.usedAlt,
      };
      const rect = rectFor(p, ctx);
      if (rect && ctx.options.style === 'size') {
        setSelectionPreview({ shape, rect, replaces: drag.mode === 'new' });
      }
    },
    onPointerMove(p, ctx) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      const rect = rectFor(p, ctx);
      if (!rect) return;
      setSelectionPreview(
        rect.width > 0 && rect.height > 0 ? { shape, rect, replaces: drag.mode === 'new' } : null,
      );
    },
    onPointerUp(p, ctx) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      const rect = rectFor(p, ctx);
      const mode = drag.mode;
      cancel();
      if (!rect) return;
      const store = ctx.actions.store;
      if (rect.width <= 0 || rect.height <= 0) {
        if (mode === 'new') deselect(store);
        return;
      }
      const { width, height } = ctx.doc;
      const alpha =
        shape === 'rect'
          ? rasterizeRect(width, height, rect, { antiAlias: false })
          : rasterizeEllipse(width, height, rect, { antiAlias: ctx.options.antiAlias !== false });
      applySelectionShape(
        selectionFromAlpha(width, height, alpha),
        mode,
        Number(ctx.options.feather) || 0,
        MARQUEE_LABELS[shape],
        store,
      );
    },
    onKey(e) {
      if (e.key !== 'Escape' || !drag) return false;
      cancel();
      return true;
    },
  };
}

export const tool: Tool = createMarqueeTool('rect');
