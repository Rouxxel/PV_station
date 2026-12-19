// Shape rasterization for selections: rectangle, ellipse and polygon -> document-sized 8-bit
// coverage (`Uint8Array`, one byte per document pixel, row-major).
//
// Pixel convention (architecture §3): pixel (x, y) covers [x, x+1) × [y, y+1) and is sampled at
// its centre (x + 0.5, y + 0.5). Shape coordinates are document pixels and may be fractional;
// shapes are clipped to the canvas and only their bounding box is visited.
//
// Coverage:
// - `antiAlias: false`: a pixel is fully selected (255) when its centre is inside the shape.
// - `antiAlias: true`, ellipse and polygon: 4×4 supersampling, samples at
//   (x + (i + 0.5) / 4, y + (j + 0.5) / 4); value = round(inside / 16 · 255).
// - `antiAlias: true`, rectangle: the exact covered area (overlap width × overlap height), so
//   fractional edges equal the covered fraction × 255 (4×4 sampling would quantise them to 1/4).
//
// Inside tests: rectangles and polygons are half-open (left/top edges inside, right/bottom edges
// outside), ellipses are closed (points on the outline are inside) so they stay symmetric.
//
// Ellipse and polygon rows are built from horizontal spans per sample row, accumulated with a
// per-row difference array: O(1) per span plus O(bounding-box width) per pixel row.

import type { Rect } from '../document/types';
import type { Point } from '../geometry/viewport';

export interface RasterizeOptions {
  antiAlias: boolean;
}

export type FillRule = 'nonzero' | 'evenodd';

export interface PolygonRasterizeOptions extends RasterizeOptions {
  /** Defaults to `'nonzero'`. */
  fillRule?: FillRule;
}

/** Supersampling factor per axis for anti-aliased ellipses and polygons. */
export const SUPERSAMPLE = 4;

const AA_LUT = buildLut(SUPERSAMPLE * SUPERSAMPLE);
const BINARY_LUT = buildLut(1);

function buildLut(samples: number): Uint8Array {
  const lut = new Uint8Array(samples + 1);
  for (let i = 0; i <= samples; i++) lut[i] = Math.round((i * 255) / samples);
  return lut;
}

function checkSize(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`invalid document size ${width}×${height}`);
  }
}

/** Rect with non-negative width/height (a negative size extends left/up from x/y). */
function normalizeRect(rect: Rect): { x0: number; y0: number; x1: number; y1: number } {
  const xa = rect.x;
  const xb = rect.x + rect.width;
  const ya = rect.y;
  const yb = rect.y + rect.height;
  return {
    x0: Math.min(xa, xb),
    x1: Math.max(xa, xb),
    y0: Math.min(ya, yb),
    y1: Math.max(ya, yb),
  };
}

function allFinite(...values: number[]): boolean {
  return values.every((v) => Number.isFinite(v));
}

/** Rows (or columns) whose pixel intersects the open interval (a, b), clipped to [0, size). */
function pixelRange(a: number, b: number, size: number): [number, number] {
  const first = Math.max(0, Math.floor(a));
  const last = Math.min(size - 1, Math.ceil(b) - 1);
  return [first, last];
}

/**
 * Rasterizes an axis-aligned rectangle. AA = exact area coverage; non-AA = pixel centre in
 * [x, x + width) × [y, y + height).
 */
export function rasterizeRect(
  width: number,
  height: number,
  rect: Rect,
  options: RasterizeOptions,
): Uint8Array {
  checkSize(width, height);
  const out = new Uint8Array(width * height);
  const { x0, y0, x1, y1 } = normalizeRect(rect);
  if (!allFinite(x0, y0, x1, y1) || x1 <= x0 || y1 <= y0) return out;

  if (!options.antiAlias) {
    const cx0 = Math.max(0, Math.ceil(x0 - 0.5));
    const cx1 = Math.min(width, Math.ceil(x1 - 0.5));
    const cy0 = Math.max(0, Math.ceil(y0 - 0.5));
    const cy1 = Math.min(height, Math.ceil(y1 - 0.5));
    for (let y = cy0; y < cy1; y++) out.fill(255, y * width + cx0, y * width + cx1);
    return out;
  }

  const [px0, px1] = pixelRange(x0, x1, width);
  const [py0, py1] = pixelRange(y0, y1, height);
  if (px0 > px1 || py0 > py1) return out;
  const coverX = new Float64Array(px1 - px0 + 1);
  for (let x = px0; x <= px1; x++) {
    coverX[x - px0] = Math.max(0, Math.min(x + 1, x1) - Math.max(x, x0));
  }
  for (let y = py0; y <= py1; y++) {
    const coverY = Math.max(0, Math.min(y + 1, y1) - Math.max(y, y0));
    const row = y * width;
    if (coverY >= 1) {
      for (let x = px0; x <= px1; x++) out[row + x] = Math.round(coverX[x - px0]! * 255);
    } else {
      for (let x = px0; x <= px1; x++) out[row + x] = Math.round(coverX[x - px0]! * coverY * 255);
    }
  }
  return out;
}

/**
 * Accumulates horizontal spans of one pixel row (sampled `s` times per pixel and axis) and writes
 * the row's coverage. Spans within one sample row must not overlap.
 */
class SpanRow {
  private readonly counts: Uint8Array;
  private readonly diff: Int32Array;
  private colMin = Infinity;
  private colMax = -1;
  private readonly lastSample: number;

  constructor(
    private readonly width: number,
    private readonly s: number,
  ) {
    this.counts = new Uint8Array(width);
    this.diff = new Int32Array(width + 1);
    this.lastSample = width * s - 1;
  }

  /** Adds the samples with x in [a, b) (or [a, b] when `inclusiveEnd`). */
  add(a: number, b: number, inclusiveEnd: boolean): void {
    const s = this.s;
    let k0 = Math.ceil(s * a - 0.5);
    let k1 = inclusiveEnd ? Math.floor(s * b - 0.5) : Math.ceil(s * b - 0.5) - 1;
    if (k0 < 0) k0 = 0;
    if (k1 > this.lastSample) k1 = this.lastSample;
    if (k0 > k1) return;
    const p0 = Math.floor(k0 / s);
    const p1 = Math.floor(k1 / s);
    if (p0 === p1) {
      this.counts[p0]! += k1 - k0 + 1;
    } else {
      this.counts[p0]! += s * (p0 + 1) - k0;
      this.counts[p1]! += k1 - s * p1 + 1;
      if (p1 > p0 + 1) {
        this.diff[p0 + 1]! += s;
        this.diff[p1]! -= s;
      }
    }
    if (p0 < this.colMin) this.colMin = p0;
    if (p1 > this.colMax) this.colMax = p1;
  }

  /** Writes the accumulated row into `out` and resets the accumulator. */
  flush(out: Uint8Array, y: number, lut: Uint8Array): void {
    if (this.colMax < 0) return;
    const row = y * this.width;
    let run = 0;
    for (let x = this.colMin; x <= this.colMax; x++) {
      run += this.diff[x]!;
      out[row + x] = lut[run + this.counts[x]!]!;
      this.counts[x] = 0;
      this.diff[x] = 0;
    }
    this.diff[this.colMax + 1] = 0;
    this.colMin = Infinity;
    this.colMax = -1;
  }
}

/** Rasterizes the ellipse inscribed in `rect` (closed inside test). */
export function rasterizeEllipse(
  width: number,
  height: number,
  rect: Rect,
  options: RasterizeOptions,
): Uint8Array {
  checkSize(width, height);
  const out = new Uint8Array(width * height);
  const { x0, y0, x1, y1 } = normalizeRect(rect);
  if (!allFinite(x0, y0, x1, y1) || x1 <= x0 || y1 <= y0 || width === 0) return out;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = (x1 - x0) / 2;
  const ry = (y1 - y0) / 2;
  const s = options.antiAlias ? SUPERSAMPLE : 1;
  const lut = options.antiAlias ? AA_LUT : BINARY_LUT;
  const spans = new SpanRow(width, s);
  const [py0, py1] = pixelRange(y0, y1, height);
  for (let y = py0; y <= py1; y++) {
    for (let j = 0; j < s; j++) {
      const dy = (y + (j + 0.5) / s - cy) / ry;
      const t = 1 - dy * dy;
      if (t < 0) continue;
      const hw = rx * Math.sqrt(t);
      spans.add(cx - hw, cx + hw, true);
    }
    spans.flush(out, y, lut);
  }
  return out;
}

/**
 * Rasterizes a closed polygon (the last point connects back to the first; self-intersections
 * allowed) with the non-zero (default) or even-odd fill rule.
 */
export function rasterizePolygon(
  width: number,
  height: number,
  points: readonly Point[],
  options: PolygonRasterizeOptions,
): Uint8Array {
  checkSize(width, height);
  const out = new Uint8Array(width * height);
  const n = points.length;
  if (n < 3 || width === 0) return out;
  const evenOdd = options.fillRule === 'evenodd';

  // Non-horizontal edges as [xTop, yTop, yBottom, dxdy, direction].
  const edges: number[][] = [];
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    if (!allFinite(a.x, a.y, b.x, b.y)) return out;
    if (a.y === b.y) continue;
    const down = b.y > a.y;
    const top = down ? a : b;
    const bottom = down ? b : a;
    edges.push([top.x, top.y, bottom.y, (bottom.x - top.x) / (bottom.y - top.y), down ? 1 : -1]);
    if (top.y < minY) minY = top.y;
    if (bottom.y > maxY) maxY = bottom.y;
  }
  if (edges.length === 0) return out;
  edges.sort((e, f) => e[1]! - f[1]!);

  const s = options.antiAlias ? SUPERSAMPLE : 1;
  const lut = options.antiAlias ? AA_LUT : BINARY_LUT;
  const spans = new SpanRow(width, s);
  let xs = new Float64Array(16);
  let ds = new Int8Array(16);
  const active: number[][] = [];
  let next = 0;
  const [py0, py1] = pixelRange(minY, maxY, height);

  for (let y = py0; y <= py1; y++) {
    for (let j = 0; j < s; j++) {
      const sy = y + (j + 0.5) / s;
      while (next < edges.length && edges[next]![1]! <= sy) active.push(edges[next++]!);
      // Drop finished edges and collect crossings of the edges spanning [yTop, yBottom).
      let count = 0;
      let w = 0;
      for (let i = 0; i < active.length; i++) {
        const e = active[i]!;
        if (e[2]! <= sy) continue;
        active[w++] = e;
        if (count === xs.length) {
          const nx = new Float64Array(count * 2);
          nx.set(xs);
          xs = nx;
          const nd = new Int8Array(count * 2);
          nd.set(ds);
          ds = nd;
        }
        // Insertion sort by x while collecting.
        const x = e[0]! + (sy - e[1]!) * e[3]!;
        let k = count++;
        while (k > 0 && xs[k - 1]! > x) {
          xs[k] = xs[k - 1]!;
          ds[k] = ds[k - 1]!;
          k--;
        }
        xs[k] = x;
        ds[k] = e[4]!;
      }
      active.length = w;
      let winding = 0;
      let start = 0;
      for (let i = 0; i < count; i++) {
        const wasInside = evenOdd ? (winding & 1) !== 0 : winding !== 0;
        winding += evenOdd ? 1 : ds[i]!;
        const inside = evenOdd ? (winding & 1) !== 0 : winding !== 0;
        if (!wasInside && inside) start = xs[i]!;
        else if (wasInside && !inside) spans.add(start, xs[i]!, false);
      }
    }
    spans.flush(out, y, lut);
  }
  return out;
}
