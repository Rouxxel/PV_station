// Snapping engine (pure). A snap target is one line in document space: a vertical line
// (`axis: 'x'`, at x = position) or a horizontal one (`axis: 'y'`). `snapTargets` collects them from
// a document (guides, document edges and centre, layer bounds, selection bounds); `snapValue`,
// `snapPoint` and `snapRect` move a value, a point or a box onto the nearest target within the
// threshold. The threshold is given in screen (CSS) pixels and converted to document pixels through
// the viewport zoom, so it feels the same at every zoom level. x and y snap independently.

import type { Document, Layer, PixelLayer, Rect } from '../document/types';

export type SnapAxis = 'x' | 'y';

export type SnapKind = 'guide' | 'document' | 'layer' | 'selection';

export interface SnapTarget {
  /** `'x'`: a vertical line at x = position; `'y'`: a horizontal line at y = position. */
  axis: SnapAxis;
  /** Document px, may be fractional (e.g. the centre of an odd-sized document). */
  position: number;
  kind: SnapKind;
  /** The guide or layer id for `guide` and `layer` targets. */
  sourceId?: string;
}

/** PRD §2.7: snapping engages within 6 screen pixels. */
export const DEFAULT_SNAP_THRESHOLD_SCREEN_PX = 6;

export interface SnapOptions {
  /** Viewport zoom: device px per document px. */
  zoom: number;
  /** Device px per screen (CSS) px; defaults to 1. */
  devicePixelRatio?: number;
  /** Defaults to `DEFAULT_SNAP_THRESHOLD_SCREEN_PX`. */
  thresholdScreenPx?: number;
  /** `false` (snapping switched off) returns the input unchanged. Defaults to true. */
  enabled?: boolean;
  /** Whether `snapRect` also tries the box's centre lines. Defaults to true. */
  rectCentre?: boolean;
}

export interface SnapResult {
  /** The snapped value: the target's position, or the input when nothing was in reach. */
  value: number;
  target: SnapTarget | null;
}

export interface PointSnapResult {
  x: number;
  y: number;
  targetX: SnapTarget | null;
  targetY: SnapTarget | null;
}

export interface RectSnapResult {
  /** Offset to add to the box so its snapped edge or centre lands on the target. */
  dx: number;
  dy: number;
  targetX: SnapTarget | null;
  targetY: SnapTarget | null;
}

/** The snap threshold in document px for these options (0 when the zoom is not positive). */
export function snapThresholdDocPx(options: SnapOptions): number {
  const screen = options.thresholdScreenPx ?? DEFAULT_SNAP_THRESHOLD_SCREEN_PX;
  const dpr = options.devicePixelRatio ?? 1;
  if (!(options.zoom > 0) || !Number.isFinite(options.zoom)) return 0;
  return (screen * dpr) / options.zoom;
}

/**
 * The target on `axis` nearest to any of `values` within the threshold, with the offset that
 * moves that value onto it. Ties keep the earlier value, then the earlier target.
 */
function nearest(
  values: readonly number[],
  axis: SnapAxis,
  targets: readonly SnapTarget[],
  options: SnapOptions,
): { delta: number; target: SnapTarget } | null {
  if (options.enabled === false) return null;
  const threshold = snapThresholdDocPx(options);
  let best: { delta: number; target: SnapTarget } | null = null;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    for (const target of targets) {
      if (target.axis !== axis) continue;
      const delta = target.position - value;
      const distance = Math.abs(delta);
      if (distance > threshold) continue;
      if (best === null || distance < Math.abs(best.delta)) best = { delta, target };
    }
  }
  return best;
}

/** Snaps one coordinate on `axis` to the nearest target within the threshold. */
export function snapValue(
  value: number,
  axis: SnapAxis,
  targets: readonly SnapTarget[],
  options: SnapOptions,
): SnapResult {
  const found = nearest([value], axis, targets, options);
  return found ? { value: found.target.position, target: found.target } : { value, target: null };
}

/** Snaps x and y independently (a point can snap on one axis only). */
export function snapPoint(
  point: { x: number; y: number },
  targets: readonly SnapTarget[],
  options: SnapOptions,
): PointSnapResult {
  const x = snapValue(point.x, 'x', targets, options);
  const y = snapValue(point.y, 'y', targets, options);
  return { x: x.value, y: y.value, targetX: x.target, targetY: y.target };
}

/**
 * Snaps a box (e.g. a layer being moved): on each axis its start edge, centre and end edge are
 * tried, and the one nearest to a target decides the offset.
 */
export function snapRect(
  rect: Rect,
  targets: readonly SnapTarget[],
  options: SnapOptions,
): RectSnapResult {
  const centre = options.rectCentre !== false;
  const xs = centre
    ? [rect.x, rect.x + rect.width / 2, rect.x + rect.width]
    : [rect.x, rect.x + rect.width];
  const ys = centre
    ? [rect.y, rect.y + rect.height / 2, rect.y + rect.height]
    : [rect.y, rect.y + rect.height];
  const x = nearest(xs, 'x', targets, options);
  const y = nearest(ys, 'y', targets, options);
  return {
    dx: x?.delta ?? 0,
    dy: y?.delta ?? 0,
    targetX: x?.target ?? null,
    targetY: y?.target ?? null,
  };
}

export interface SnapTargetOptions {
  /** Which target kinds to collect; each defaults to true. */
  guides?: boolean;
  document?: boolean;
  layers?: boolean;
  selection?: boolean;
  /** Guides left out (e.g. the guide being dragged). */
  excludeGuideIds?: readonly string[];
  /** Layers left out (e.g. the layers being moved). */
  excludeLayerIds?: readonly string[];
  /**
   * The bounds of a pixel layer in document px, or null for none. Defaults to the layer's buffer
   * rectangle (offset + size); callers that know the opaque content bounds can pass those.
   */
  layerBounds?: (layer: PixelLayer) => Rect | null;
}

function pushRect(out: SnapTarget[], rect: Rect, kind: SnapKind, sourceId?: string): void {
  if (!(rect.width > 0) || !(rect.height > 0)) return;
  const extra = sourceId === undefined ? {} : { sourceId };
  for (const position of [rect.x, rect.x + rect.width / 2, rect.x + rect.width]) {
    out.push({ axis: 'x', position, kind, ...extra });
  }
  for (const position of [rect.y, rect.y + rect.height / 2, rect.y + rect.height]) {
    out.push({ axis: 'y', position, kind, ...extra });
  }
}

function defaultLayerBounds(layer: PixelLayer): Rect {
  return { x: layer.offsetX, y: layer.offsetY, width: layer.width, height: layer.height };
}

/** Visible pixel layers (inside visible groups only), bottom to top. */
function visiblePixelLayers(layers: readonly Layer[], out: PixelLayer[] = []): PixelLayer[] {
  for (const layer of layers) {
    if (!layer.visible) continue;
    if (layer.kind === 'group') visiblePixelLayers(layer.children, out);
    else if (layer.kind === 'pixel') out.push(layer);
  }
  return out;
}

/**
 * The snap targets of `doc`, in priority order for equal distances: guides, then the document
 * edges and centre lines, then the edges and centres of visible pixel layers, then the selection
 * bounds.
 */
export function snapTargets(doc: Document, options: SnapTargetOptions = {}): SnapTarget[] {
  const out: SnapTarget[] = [];
  if (options.guides !== false) {
    const excluded = new Set(options.excludeGuideIds ?? []);
    for (const guide of doc.guides) {
      if (excluded.has(guide.id)) continue;
      out.push({ axis: guide.axis, position: guide.position, kind: 'guide', sourceId: guide.id });
    }
  }
  if (options.document !== false) {
    pushRect(out, { x: 0, y: 0, width: doc.width, height: doc.height }, 'document');
  }
  if (options.layers !== false) {
    const excluded = new Set(options.excludeLayerIds ?? []);
    const bounds = options.layerBounds ?? defaultLayerBounds;
    for (const layer of visiblePixelLayers(doc.layers)) {
      if (excluded.has(layer.id)) continue;
      const rect = bounds(layer);
      if (rect) pushRect(out, rect, 'layer', layer.id);
    }
  }
  if (options.selection !== false && doc.selection) {
    pushRect(out, doc.selection.bounds, 'selection');
  }
  return out;
}
