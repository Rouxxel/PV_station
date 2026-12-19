// Lasso (L) and, through `createLassoTool('polygon')` in ./lassoPolygon.ts, the Polygonal Lasso:
// both live in the `lasso` group, Shift+L cycles between them.
//
// - Freehand: a drag records the pointer path in document space (every coalesced sample, see
//   `input.ts`); the release closes the path back to its start.
// - Polygonal: each click adds a vertex and a rubber-band segment follows the pointer. Enter, a
//   double-click or a click on the first vertex closes the polygon; Backspace/Delete removes the
//   last vertex (the last one cancels); Escape cancels and leaves the selection unchanged. Shift
//   constrains the next segment to 45° steps.
//
// The closed path is rasterized with the non-zero rule (`rasterizePolygon`, anti-aliased unless
// the option is off) and combined into the selection exactly like a marquee
// (`applySelectionShape`: feather, then New/Add/Subtract/Intersect), one history step per path.
// Shift/Alt at the start of a path pick Add/Subtract/Intersect when a selection exists
// (`marqueeMode`). A path that encloses nothing deselects in New mode and does nothing otherwise.
// While drawing, the path's outline is shown as marching ants by the selection overlay pass.

import { docToScreen, type Point } from '../core/geometry/viewport';
import { rasterizePolygon } from '../core/selection/rasterize';
import { selectionFromAlpha, type SelectionMode } from '../core/selection/selection';
import { setSelectionPreview } from '../render/passes/selection.pass';
import { activeSelection, applySelectionShape, deselect } from '../state/actions/selection';
import { marqueeMode, marqueeOptionsSchema } from './marquee';
import type { Tool, ToolContext, ToolOption, ToolPointer } from './types';

export type LassoKind = 'freehand' | 'polygon';

export const LASSO_LABELS: Record<LassoKind, string> = {
  freehand: 'Lasso',
  polygon: 'Polygonal Lasso',
};

/** Screen distance (CSS px) within which a click hits the first vertex. */
export const CLOSE_RADIUS_PX = 6;
/** Two clicks within this time (ms) and distance (CSS px) are a double-click. */
export const DOUBLE_CLICK_MS = 400;
export const DOUBLE_CLICK_PX = 4;

const OPTION_KEYS = ['mode', 'feather', 'antiAlias'];

/** Mode, feather and anti-alias: the marquee's options without its style fields. */
export function lassoOptionsSchema(): ToolOption[] {
  return marqueeOptionsSchema('ellipse').filter((option) => OPTION_KEYS.includes(option.key));
}

/**
 * `to` constrained to the nearest 45° direction from `from`: the projection of `to` onto that
 * direction (so the pointer stays on the perpendicular through the constrained end).
 */
export function constrain45(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (dx === 0 && dy === 0) return { ...to };
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const ux = Math.round(Math.cos(angle) * 1e12) / 1e12;
  const uy = Math.round(Math.sin(angle) * 1e12) / 1e12;
  const length = (dx * ux + dy * uy) / (ux * ux + uy * uy);
  return { x: from.x + ux * length, y: from.y + uy * length };
}

/** The selection mode at the start of a path (option, overridden by Shift/Alt). */
function startMode(p: ToolPointer, ctx: ToolContext): SelectionMode {
  const option = String(ctx.options.mode) as SelectionMode;
  return marqueeMode(
    ['new', 'add', 'subtract', 'intersect'].includes(option) ? option : 'new',
    p.shiftKey,
    p.altKey,
    activeSelection(ctx.doc) !== null,
  ).mode;
}

/** Rasterizes the closed path and combines it into the selection as one step. */
export function commitLassoPath(
  points: readonly Point[],
  mode: SelectionMode,
  ctx: ToolContext,
  label: string,
): boolean {
  const store = ctx.actions.store;
  const { width, height } = ctx.doc;
  const alpha = rasterizePolygon(width, height, points, {
    antiAlias: ctx.options.antiAlias !== false,
    fillRule: 'nonzero',
  });
  if (!alpha.some((v) => v !== 0)) return mode === 'new' ? deselect(store) : false;
  return applySelectionShape(
    selectionFromAlpha(width, height, alpha),
    mode,
    Number(ctx.options.feather) || 0,
    label,
    store,
  );
}

function docPoint(p: ToolPointer): Point {
  return { x: p.docX, y: p.docY };
}

function samePoint(a: Point | undefined, b: Point): boolean {
  return a !== undefined && a.x === b.x && a.y === b.y;
}

function createFreehand(): Tool {
  let path: { pointerId: number; points: Point[]; mode: SelectionMode } | null = null;

  function cancel(): void {
    path = null;
    setSelectionPreview(null);
  }

  function add(p: ToolPointer): void {
    if (!path) return;
    const point = docPoint(p);
    if (!samePoint(path.points[path.points.length - 1], point)) path.points.push(point);
  }

  function preview(): void {
    if (!path) return;
    setSelectionPreview({
      shape: 'path',
      points: [...path.points],
      closed: false,
      replaces: path.mode === 'new',
    });
  }

  return {
    id: 'lasso',
    label: LASSO_LABELS.freehand,
    shortcut: { keys: 'L', context: 'canvas' },
    group: 'lasso',
    cursor: 'crosshair',
    icon: 'lasso',
    optionsSchema: lassoOptionsSchema(),
    onDeactivate: cancel,
    onPointerDown(p, ctx) {
      path = { pointerId: p.pointerId, points: [docPoint(p)], mode: startMode(p, ctx) };
    },
    onPointerMove(p) {
      if (!path || p.pointerId !== path.pointerId || p.buttons === 0) return;
      add(p);
      preview();
    },
    onPointerUp(p, ctx) {
      if (!path || p.pointerId !== path.pointerId) return;
      add(p);
      const { points, mode } = path;
      cancel();
      commitLassoPath(points, mode, ctx, LASSO_LABELS.freehand);
    },
    onKey(e) {
      if (e.key !== 'Escape' || !path) return false;
      cancel();
      return true;
    },
  };
}

function createPolygon(): Tool {
  let polygon: { vertices: Point[]; mode: SelectionMode } | null = null;
  /** The rubber-band end (document px), already constrained. */
  let hover: Point | null = null;
  let lastClick: { time: number; x: number; y: number } | null = null;

  function cancel(): void {
    polygon = null;
    hover = null;
    lastClick = null;
    setSelectionPreview(null);
  }

  function preview(): void {
    if (!polygon) return;
    const points = hover ? [...polygon.vertices, hover] : [...polygon.vertices];
    setSelectionPreview({ shape: 'path', points, closed: false, replaces: polygon.mode === 'new' });
  }

  function target(p: ToolPointer): Point {
    const last = polygon?.vertices[polygon.vertices.length - 1];
    const point = docPoint(p);
    return last && p.shiftKey ? constrain45(last, point) : point;
  }

  function close(ctx: ToolContext): void {
    if (!polygon) return;
    const { vertices, mode } = polygon;
    cancel();
    commitLassoPath(vertices, mode, ctx, LASSO_LABELS.polygon);
  }

  return {
    id: 'lasso-polygon',
    label: LASSO_LABELS.polygon,
    shortcut: { keys: 'L', context: 'canvas' },
    group: 'lasso',
    cursor: 'crosshair',
    icon: 'lasso-polygon',
    optionsSchema: lassoOptionsSchema(),
    onDeactivate: cancel,
    onPointerDown(p, ctx) {
      const click = { time: p.timeStamp, x: p.screenX, y: p.screenY };
      const previous = lastClick;
      lastClick = click;
      if (!polygon) {
        polygon = { vertices: [docPoint(p)], mode: startMode(p, ctx) };
        hover = null;
        preview();
        return;
      }
      const isDouble =
        previous !== null &&
        click.time - previous.time <= DOUBLE_CLICK_MS &&
        Math.hypot(click.x - previous.x, click.y - previous.y) <= DOUBLE_CLICK_PX;
      if (isDouble) {
        close(ctx);
        return;
      }
      const first = docToScreen(ctx.viewport, polygon.vertices[0]!);
      if (
        polygon.vertices.length >= 3 &&
        Math.hypot(p.screenX - first.x, p.screenY - first.y) <= CLOSE_RADIUS_PX
      ) {
        close(ctx);
        return;
      }
      const point = target(p);
      if (!samePoint(polygon.vertices[polygon.vertices.length - 1], point)) {
        polygon.vertices.push(point);
      }
      hover = null;
      preview();
    },
    onPointerMove(p) {
      if (!polygon) return;
      hover = target(p);
      preview();
    },
    onKey(e, ctx) {
      if (!polygon) return false;
      switch (e.key) {
        case 'Escape':
          cancel();
          return true;
        case 'Enter':
          close(ctx);
          return true;
        case 'Backspace':
        case 'Delete':
          polygon.vertices.pop();
          lastClick = null;
          if (polygon.vertices.length === 0) cancel();
          else preview();
          return true;
        default:
          return false;
      }
    },
  };
}

/** Builds one of the two lasso tools. */
export function createLassoTool(kind: LassoKind): Tool {
  return kind === 'freehand' ? createFreehand() : createPolygon();
}

export const tool: Tool = createLassoTool('freehand');
