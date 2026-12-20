// Curve LUT construction for the Curves adjustment.
//
// A curve is 2..16 control points `{ x, y }` in 0..255 space with strictly increasing `x`.
// It is turned into a 256-entry byte LUT once, deterministically:
//
// - Exactly 2 points: straight linear interpolation between them.
// - 3+ points: Fritsch–Carlson monotone cubic interpolation (a cubic Hermite spline whose
//   tangents are constrained so the interpolant is monotone wherever the input points are
//   monotone — including plateaus, which get zero tangents at both segment ends).
// - Endpoint clamping: input values outside the x-range of the points map to the first/last
//   point's y (flat extrapolation, never linear extension).
// - Evaluated values are clamped to [0, 255] and rounded half up with `Math.round` before
//   storage (a Uint8ClampedArray would round half to even); the LUT is a plain Uint8Array
//   because its entries are already exact integers.
//
// Invalid input is rejected with a RangeError: fewer than 2 or more than 16 points,
// non-finite or out-of-range coordinates, duplicate or unsorted (non-increasing) x values.

import type { CurvePoint } from './types';

export const MIN_CURVE_POINTS = 2;
export const MAX_CURVE_POINTS = 16;
export const CURVE_LUT_SIZE = 256;

/** Validate the control points and return them as a mutable copy of numbers. */
function validatePoints(points: readonly CurvePoint[]): { x: number; y: number }[] {
  if (points.length < MIN_CURVE_POINTS || points.length > MAX_CURVE_POINTS) {
    throw new RangeError(
      `A curve needs ${MIN_CURVE_POINTS}..${MAX_CURVE_POINTS} points, got ${points.length}`,
    );
  }
  const copy = points.map((p) => ({ x: p.x, y: p.y }));
  for (let i = 0; i < copy.length; i++) {
    const p = copy[i]!;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      throw new RangeError(`Curve point ${i} has a non-finite coordinate (${p.x}, ${p.y})`);
    }
    if (p.x < 0 || p.x > 255 || p.y < 0 || p.y > 255) {
      throw new RangeError(`Curve point ${i} (${p.x}, ${p.y}) is outside 0..255`);
    }
    if (i > 0 && p.x <= copy[i - 1]!.x) {
      throw new RangeError(
        `Curve point x values must be strictly increasing (point ${i} x=${p.x} follows x=${copy[i - 1]!.x})`,
      );
    }
  }
  return copy;
}

/**
 * Fritsch–Carlson tangents: secant slopes `d`, initial tangents the mean of neighbouring
 * secants (zero when the secants change sign), zero tangents around plateaus, then per-segment
 * scaling so `alpha² + beta² ≤ 9`, which makes the Hermite spline monotone for monotone data.
 */
function monotoneTangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    d.push((ys[i + 1]! - ys[i]!) / (xs[i + 1]! - xs[i]!));
  }
  const m = new Array<number>(n).fill(0);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const before = d[i - 1]!;
    const after = d[i]!;
    m[i] = before * after <= 0 ? 0 : (before + after) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    const slope = d[i]!;
    if (slope === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const alpha = m[i]! / slope;
    const beta = m[i + 1]! / slope;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const tau = 3 / Math.sqrt(magnitude);
      m[i] = tau * alpha * slope;
      m[i + 1] = tau * beta * slope;
    }
  }
  return m;
}

/** Evaluate the piecewise curve (endpoint-clamped) at integer input `x` in 0..255. */
function evaluate(xs: number[], ys: number[], m: number[], x: number): number {
  if (x <= xs[0]!) return ys[0]!;
  const last = xs.length - 1;
  if (x >= xs[last]!) return ys[last]!;
  let seg = 0;
  while (seg < last - 1 && x >= xs[seg + 1]!) seg++;
  const x0 = xs[seg]!;
  const x1 = xs[seg + 1]!;
  const h = x1 - x0;
  const t = (x - x0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  // Cubic Hermite basis functions.
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * ys[seg]! + h10 * h * m[seg]! + h01 * ys[seg + 1]! + h11 * h * m[seg + 1]!;
}

/**
 * Build the 256-entry LUT for one channel's control points.
 *
 * The result is deterministic (pure function of the points) and monotone non-decreasing for
 * monotone non-decreasing input points, plateaus included. Throws a RangeError on invalid input.
 */
export function buildCurveLut(points: readonly CurvePoint[]): Uint8Array {
  const copy = validatePoints(points);
  const xs = copy.map((p) => p.x);
  const ys = copy.map((p) => p.y);
  // Two points interpolate linearly; endpoint tangents make the cubic degenerate to the same
  // line, but the linear path is exact by construction.
  const tangents =
    copy.length === 2
      ? [(ys[1]! - ys[0]!) / (xs[1]! - xs[0]!), (ys[1]! - ys[0]!) / (xs[1]! - xs[0]!)]
      : monotoneTangents(xs, ys);
  const lut = new Uint8Array(CURVE_LUT_SIZE);
  for (let x = 0; x < CURVE_LUT_SIZE; x++) {
    const value = evaluate(xs, ys, tangents, x);
    const clamped = Math.min(255, Math.max(0, value));
    // Math.round explicitly: half up, deterministic, independent of typed-array rounding.
    lut[x] = Math.round(clamped);
  }
  return lut;
}
