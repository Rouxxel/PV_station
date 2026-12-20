// Shared snapping glue for tool pointer drags (PRD §2.7). The pure maths lives in
// `core/geometry/snapping.ts`; this module collects the document's targets with the tool's
// exclusions, applies the live viewport and View > Snap flag, and mirrors the targets hit by the
// current drag into the guides overlay pass as transient snap lines.

import type { Rect } from '../../core/document/types';
import {
  snapPoint,
  snapRect,
  snapTargets,
  type PointSnapResult,
  type RectSnapResult,
  type SnapAxis,
  type SnapOptions,
  type SnapTarget,
  type SnapTargetOptions,
} from '../../core/geometry/snapping';
import type { Point } from '../../core/geometry/viewport';
import { setSnapLines, type SnapLine } from '../../render/passes/guides.pass';
import type { ToolContext } from '../types';

export interface ToolSnapOptions extends SnapTargetOptions {
  /** Axes that may snap; both by default. */
  axes?: readonly SnapAxis[];
  /** Whether rectangle drags try their centre lines as well as their edges. Default true. */
  rectCentre?: boolean;
}

function coreOptions(ctx: ToolContext, options: ToolSnapOptions): SnapOptions {
  return {
    zoom: ctx.viewport.zoom,
    devicePixelRatio: ctx.viewport.devicePixelRatio,
    enabled: ctx.actions.store.getState().ui.snap,
    rectCentre: options.rectCentre,
  };
}

function targetsFor(ctx: ToolContext, options: ToolSnapOptions): SnapTarget[] {
  const axes = new Set<SnapAxis>(options.axes ?? ['x', 'y']);
  return snapTargets(ctx.doc, options).filter((target) => axes.has(target.axis));
}

function uniqueLines(targets: readonly (SnapTarget | null)[]): SnapLine[] {
  const seen = new Set<string>();
  const lines: SnapLine[] = [];
  for (const target of targets) {
    if (!target) continue;
    const key = `${target.axis}:${target.position}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push({ axis: target.axis, position: target.position });
  }
  return lines;
}

function showLines(targets: readonly (SnapTarget | null)[]): void {
  const lines = uniqueLines(targets);
  setSnapLines(lines.length === 0 ? null : lines);
}

/** Hides the transient snap lines (drag end, cancel, or tool switch). */
export function clearSnapDragLines(): void {
  setSnapLines(null);
}

/** Snaps one dragged point and shows the target line(s) it hit, if any. */
export function snapDragPoint(
  ctx: ToolContext,
  point: Point,
  options: ToolSnapOptions = {},
): PointSnapResult {
  const snapped = snapPoint(point, targetsFor(ctx, options), coreOptions(ctx, options));
  showLines([snapped.targetX, snapped.targetY]);
  return snapped;
}

/**
 * Snaps several points against the same target set and shows every line hit. Used when more
 * than one endpoint belongs to the dragged geometry (for example a gradient line).
 */
export function snapDragPoints(
  ctx: ToolContext,
  points: readonly Point[],
  options: ToolSnapOptions = {},
): PointSnapResult[] {
  const targets = targetsFor(ctx, options);
  const snap = coreOptions(ctx, options);
  const results = points.map((point) => snapPoint(point, targets, snap));
  showLines(results.flatMap((result) => [result.targetX, result.targetY]));
  return results;
}

/**
 * Snaps a dragged box by translating it so its nearest edge or centre lands on the target.
 * `rectCentre: false` restricts the box to edge snapping (Crop).
 */
export function snapDragRect(
  ctx: ToolContext,
  rect: Rect,
  options: ToolSnapOptions = {},
): RectSnapResult {
  const snapped = snapRect(rect, targetsFor(ctx, options), coreOptions(ctx, options));
  showLines([snapped.targetX, snapped.targetY]);
  return snapped;
}
