/**
 * Free Transform geometry (PRD §2.4): the affine map of a transform session built from its
 * numeric fields, the way back from a matrix to fields, the transformed bounding quad, and the
 * handle helpers the tool uses for hit-testing and drags.
 *
 * Conventions:
 * - Everything is in document pixels; y points down, positive angles turn clockwise on screen
 *   (as in `resample.ts`).
 * - A session transforms a `source` rectangle (the bounds of the pixels it lifted). The
 *   reference point is the centre of that rectangle: the forward map is
 *   `M = T(x, y) · R(angle) · S(scaleX, scaleY) · T(−centre)`, so `x, y` is where the centre
 *   lands, `scaleX/scaleY` are signed factors (negative = flipped along that axis of the box)
 *   and `angle` is in degrees.
 * - Handles are named in the source rectangle's own frame (`n` = its top edge), so a flipped or
 *   rotated box keeps its handle names; hit-testing is purely positional.
 * - Canonical fields (what `decomposeTransform` returns): `scaleY > 0`, the flip (if any) carried
 *   by `scaleX < 0`, `angle` in (−180, 180]. A vertical flip equals a horizontal flip turned by
 *   180°, so fields with `scaleY < 0` describe the same matrix as their canonical form.
 */

import type { Rect } from '../document/types.ts';
import { invertMat3, multiplyMat3, rotateMap, scaleMap, translateMap } from './resample.ts';
import { applyMat3, type Mat3, type Point } from './viewport.ts';

export interface TransformFields {
  /** Where the source centre lands (document px). */
  readonly x: number;
  readonly y: number;
  /** Signed scale factors along the box's own axes; negative flips. */
  readonly scaleX: number;
  readonly scaleY: number;
  /** Degrees, clockwise on screen. */
  readonly angle: number;
}

/** Handle ids in the source rectangle's frame; corners and edge midpoints. */
export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLE_IDS: readonly HandleId[] = Object.freeze([
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
]);

/** Each handle's position in units of the half extents: (−1, −1) = top-left corner. */
export const HANDLE_SIGNS: Readonly<Record<HandleId, readonly [number, number]>> = Object.freeze({
  nw: [-1, -1],
  n: [0, -1],
  ne: [1, -1],
  e: [1, 0],
  se: [1, 1],
  s: [0, 1],
  sw: [-1, 1],
  w: [-1, 0],
});

/** What a press at a point would grab. */
export type TransformHit =
  | { readonly kind: 'scale'; readonly handle: HandleId }
  | { readonly kind: 'rotate' }
  | { readonly kind: 'move' };

/** The centre of `rect`, the session's reference point. */
export function referencePoint(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/** The fields of an untransformed source: centre in place, 100 %, 0°. */
export function identityFields(rect: Rect): TransformFields {
  const centre = referencePoint(rect);
  return { x: centre.x, y: centre.y, scaleX: 1, scaleY: 1, angle: 0 };
}

/** True when `fields` leave `rect` exactly where it is. */
export function isIdentity(rect: Rect, fields: TransformFields): boolean {
  const centre = referencePoint(rect);
  return (
    fields.x === centre.x &&
    fields.y === centre.y &&
    fields.scaleX === 1 &&
    fields.scaleY === 1 &&
    normalizeAngle(fields.angle) === 0
  );
}

/** `angle` folded into (−180, 180]. */
export function normalizeAngle(angle: number): number {
  let a = angle % 360;
  if (a <= -180) a += 360;
  else if (a > 180) a -= 360;
  // Avoid −0 so equality checks and displays stay clean.
  return a === 0 ? 0 : a;
}

/** The forward map (document → document) of `fields` applied to `rect`. */
export function transformMatrix(rect: Rect, fields: TransformFields): Mat3 {
  const centre = referencePoint(rect);
  let m = translateMap(-centre.x, -centre.y);
  m = multiplyMat3(scaleMap(fields.scaleX, fields.scaleY), m);
  m = multiplyMat3(rotateMap(fields.angle), m);
  return multiplyMat3(translateMap(fields.x, fields.y), m);
}

/**
 * Fields of a forward matrix built by `transformMatrix` for `rect`, in canonical form (see the
 * module comment). Skew is not representable: the result keeps the matrix's second column and
 * derives the angle from it. Throws for a singular matrix.
 */
export function decomposeTransform(rect: Rect, m: Mat3): TransformFields {
  const [a, b, , c, d] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new RangeError('Matrix is not invertible.');
  }
  // Column 2 = scaleY · (−sin, cos) with scaleY > 0.
  const scaleY = Math.hypot(c, d);
  const rad = Math.atan2(-c, d);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Column 1 = scaleX · (cos, sin); the sign carries the flip.
  const scaleX = a * cos + b * sin;
  const centre = applyMat3(m, referencePoint(rect));
  return {
    x: centre.x,
    y: centre.y,
    scaleX,
    scaleY,
    angle: normalizeAngle((rad * 180) / Math.PI),
  };
}

/** `fields` in canonical form (same matrix): a negative `scaleY` becomes a 180° turn. */
export function canonicalFields(fields: TransformFields): TransformFields {
  if (fields.scaleY >= 0) return { ...fields, angle: normalizeAngle(fields.angle) };
  return {
    ...fields,
    scaleX: -fields.scaleX,
    scaleY: -fields.scaleY,
    angle: normalizeAngle(fields.angle + 180),
  };
}

/** The transformed corners of `rect`, in order nw, ne, se, sw (source frame names). */
export function transformQuad(rect: Rect, fields: TransformFields): [Point, Point, Point, Point] {
  const m = transformMatrix(rect, fields);
  const x1 = rect.x + rect.width;
  const y1 = rect.y + rect.height;
  return [
    applyMat3(m, { x: rect.x, y: rect.y }),
    applyMat3(m, { x: x1, y: rect.y }),
    applyMat3(m, { x: x1, y: y1 }),
    applyMat3(m, { x: rect.x, y: y1 }),
  ];
}

/** The axis-aligned bounds of a quad (fractional). */
export function quadBounds(quad: readonly Point[]): Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of quad) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Every handle's position in document px. */
export function handlePositions(rect: Rect, fields: TransformFields): Record<HandleId, Point> {
  const m = transformMatrix(rect, fields);
  const centre = referencePoint(rect);
  const out = {} as Record<HandleId, Point>;
  for (const id of HANDLE_IDS) {
    const [sx, sy] = HANDLE_SIGNS[id];
    out[id] = applyMat3(m, {
      x: centre.x + (sx * rect.width) / 2,
      y: centre.y + (sy * rect.height) / 2,
    });
  }
  return out;
}

/** True when `point` lies inside the transformed rectangle. */
export function insideTransform(rect: Rect, fields: TransformFields, point: Point): boolean {
  let inverse: Mat3;
  try {
    inverse = invertMat3(transformMatrix(rect, fields));
  } catch {
    return false;
  }
  const p = applyMat3(inverse, point);
  return (
    p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height
  );
}

export interface HitTestOptions {
  /** Grab radius of a handle (document px; the tool converts from screen px). */
  tolerance: number;
  /** How far outside a corner (beyond `tolerance`) a press still rotates (document px). */
  rotateReach: number;
}

/**
 * What a press at `point` grabs: a scale handle (nearest within `tolerance`), the rotate zone
 * just outside a corner, the inside of the box (move), or nothing (null).
 */
export function hitTestTransform(
  rect: Rect,
  fields: TransformFields,
  point: Point,
  { tolerance, rotateReach }: HitTestOptions,
): TransformHit | null {
  const handles = handlePositions(rect, fields);
  let best: HandleId | null = null;
  let bestDistance = Infinity;
  for (const id of HANDLE_IDS) {
    const h = handles[id];
    const distance = Math.hypot(point.x - h.x, point.y - h.y);
    if (distance <= tolerance && distance < bestDistance) {
      best = id;
      bestDistance = distance;
    }
  }
  if (best) return { kind: 'scale', handle: best };
  if (insideTransform(rect, fields, point)) return { kind: 'move' };
  for (const id of ['nw', 'ne', 'se', 'sw'] as const) {
    const h = handles[id];
    if (Math.hypot(point.x - h.x, point.y - h.y) <= tolerance + rotateReach) {
      return { kind: 'rotate' };
    }
  }
  return null;
}

export interface ScaleDragOptions {
  /** Keep the aspect ratio (the default; Shift turns it off). */
  proportional: boolean;
  /** Scale about the centre instead of the opposite handle (Alt). */
  fromCentre: boolean;
}

/**
 * Fields after dragging `handle` of the box described by `start` to `pointer` (document px).
 * The opposite handle (or, with `fromCentre`, the centre) stays put. Proportional corner drags
 * follow the pointer's projection on the diagonal; proportional edge drags scale the other axis
 * by the same amount about the centre line. Extents never shrink below 1 px; dragging past the
 * anchor flips.
 */
export function scaleByHandle(
  rect: Rect,
  start: TransformFields,
  handle: HandleId,
  pointer: Point,
  { proportional, fromCentre }: ScaleDragOptions,
): TransformFields {
  const [hx, hy] = HANDLE_SIGNS[handle];
  // Local frame of the start box: origin at its centre, axes along its (unscaled) sides.
  const frame = multiplyMat3(translateMap(start.x, start.y), rotateMap(start.angle));
  const q = applyMat3(invertMat3(frame), pointer);
  const w0 = start.scaleX * rect.width;
  const h0 = start.scaleY * rect.height;
  const hpos = { x: (hx * w0) / 2, y: (hy * h0) / 2 };
  const anchor = fromCentre ? { x: 0, y: 0 } : { x: -hpos.x, y: -hpos.y };
  const span = { x: hpos.x - anchor.x, y: hpos.y - anchor.y };
  let fx = 1;
  let fy = 1;
  if (hx !== 0 && hy !== 0 && proportional) {
    const length2 = span.x * span.x + span.y * span.y;
    const f = ((q.x - anchor.x) * span.x + (q.y - anchor.y) * span.y) / length2;
    fx = f;
    fy = f;
  } else {
    if (hx !== 0) fx = (q.x - anchor.x) / span.x;
    if (hy !== 0) fy = (q.y - anchor.y) / span.y;
    if (proportional && hy === 0) fy = Math.abs(fx);
    if (proportional && hx === 0) fx = Math.abs(fy);
  }
  fx = atLeastOnePixel(fx, w0);
  fy = atLeastOnePixel(fy, h0);
  if (hx !== 0 && hy !== 0 && proportional) {
    // Keep the factors equal after the 1 px floor.
    const f = Math.abs(fx) >= Math.abs(fy) ? fx : fy;
    fx = f;
    fy = f;
  }
  const centreX = fromCentre || hx === 0 ? 0 : anchor.x + (span.x * fx) / 2;
  const centreY = fromCentre || hy === 0 ? 0 : anchor.y + (span.y * fy) / 2;
  const centre = applyMat3(frame, { x: centreX, y: centreY });
  return {
    x: centre.x,
    y: centre.y,
    scaleX: start.scaleX * fx,
    scaleY: start.scaleY * fy,
    angle: start.angle,
  };
}

/** A factor whose extent `|extent · f|` is at least 1 px (keeping its sign). */
function atLeastOnePixel(f: number, extent: number): number {
  const min = 1 / Math.abs(extent);
  if (Math.abs(f) >= min) return f;
  return f < 0 ? -min : min;
}

/** Angle step used while Shift is held during a rotate drag. */
export const ROTATE_SNAP_DEG = 15;

/**
 * Fields after a rotate drag from `from` to `to` (document px) about the box centre. `snap`
 * rounds the resulting angle to 15° steps.
 */
export function rotateByDrag(
  start: TransformFields,
  from: Point,
  to: Point,
  snap: boolean,
): TransformFields {
  const a0 = Math.atan2(from.y - start.y, from.x - start.x);
  const a1 = Math.atan2(to.y - start.y, to.x - start.x);
  let angle = start.angle + ((a1 - a0) * 180) / Math.PI;
  if (snap) angle = Math.round(angle / ROTATE_SNAP_DEG) * ROTATE_SNAP_DEG;
  return { ...start, angle: normalizeAngle(angle) };
}

/** Fields mirrored along the box's own horizontal or vertical axis (about its centre). */
export function flipFields(
  fields: TransformFields,
  axis: 'horizontal' | 'vertical',
): TransformFields {
  return axis === 'horizontal'
    ? { ...fields, scaleX: -fields.scaleX }
    : { ...fields, scaleY: -fields.scaleY };
}
