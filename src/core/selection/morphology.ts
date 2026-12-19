// Selection morphology on coverage masks (Select > Modify: Expand, Contract, Smooth, Border).
//
// Masks are one byte of coverage per pixel (row-major, `mask.length === width * height`). Every
// function returns a NEW array and never mutates its input.
//
// Structure: the shape is the mask thresholded at 128 (coverage ≥ 128 = inside). Partial input
// coverage only matters through that threshold; output edges are re-anti-aliased from exact
// distances (see below), and a radius of 0 returns an unchanged copy.
//
// Expand / Contract use a CIRCULAR structuring element of radius r (Photoshop expands with rounded
// corners): Expand selects every pixel whose centre lies within Euclidean distance r of an inside
// pixel centre; Contract keeps the inside pixels farther than r from every outside pixel, i.e.
// contract(A) = ¬expand(¬A). Straight edges therefore move by exactly r px, and corners follow the
// disc. Distances come from the exact Euclidean distance transform of Felzenszwalb & Huttenlocher
// (two separable 1-D lower-envelope passes): O(n) whatever the radius. Only the shape's bounds
// plus the reach are processed.
//   Anti-aliasing: a pixel just outside the expanded shape, at distance d > r, gets coverage
//   r + 0.5 − d (clamped to 0). That value is always < 0.5 (stored ≤ 127), so straight edges stay
//   crisp, rounded corners get a soft rim, and thresholding the result at 128 gives back exactly
//   the structuring-element shape. Contract mirrors it (kept pixels near the disc rim get ≥ 128).
//   Canvas edges: pixels beyond the canvas do not count as outside, so Contract does not eat in
//   from the canvas bounds (Select All stays Select All; Photoshop's default).
//
// Smooth (radius r): a binary majority (median) filter over the (2r+1)² square window, i.e. a box
// blur of the thresholded shape re-thresholded at one half. It removes specks and gaps narrower
// than about r px and rounds jagged corners; output is binary (0 / 255). Running sums make it O(n)
// whatever the radius. Canvas edges repeat the border pixel (as in `feather`), so a selection
// touching the canvas edge is not eroded there.
//
// Border (width w): the band expand(⌈w/2⌉) XOR contract(⌊w/2⌋) straddling the selection edge,
// computed as expand · (1 − contract) on coverage. Thresholded at 128 it is exactly the XOR of the
// thresholded expand and contract results.

/** Expand / Contract / Smooth radius limit (PRD: 1–100 px). */
export const MAX_MODIFY_RADIUS = 100;
/** Border width limit (PRD: 1–200 px). */
export const MAX_BORDER_WIDTH = 200;

/** Coverage at or above this value counts as inside the shape. */
export const STRUCTURE_THRESHOLD = 128;

/** Distance-transform stand-in for "no feature pixel" (finite, so the envelope maths stays NaN-free). */
const FAR = 1e20;

interface Region {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function checkMask(mask: Uint8Array, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`invalid mask size ${width}×${height}`);
  }
  if (mask.length !== width * height) {
    throw new RangeError(`mask has ${mask.length} values, expected ${width * height}`);
  }
}

function clampInt(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(0, Math.round(value)));
}

/** Bounds of the thresholded shape grown by `pad` px and clipped to the canvas, or null if empty. */
function shapeRegion(mask: Uint8Array, width: number, height: number, pad: number): Region | null {
  let minX = width;
  let maxX = -1;
  let minY = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let any = false;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]! >= STRUCTURE_THRESHOLD) {
        any = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (any) {
      if (minY < 0) minY = y;
      maxY = y;
    }
  }
  if (minY < 0) return null;
  return {
    x0: Math.max(0, minX - pad),
    y0: Math.max(0, minY - pad),
    x1: Math.min(width, maxX + 1 + pad),
    y1: Math.min(height, maxY + 1 + pad),
  };
}

/**
 * 1-D squared Euclidean distance transform (Felzenszwalb & Huttenlocher) of `f[0..n)` into `d`.
 * `v` / `z` are scratch buffers of at least n and n + 1 entries.
 */
function edt1d(f: Float64Array, d: Float64Array, n: number, v: Int32Array, z: Float64Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const fq = f[q]! + q * q;
    let p = v[k]!;
    let s = (fq - (f[p]! + p * p)) / (2 * (q - p));
    // z[0] = −∞, so k never drops below 0.
    while (s <= z[k]!) {
      k--;
      p = v[k]!;
      s = (fq - (f[p]! + p * p)) / (2 * (q - p));
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const p = v[k]!;
    d[q] = (q - p) * (q - p) + f[p]!;
  }
}

/**
 * Squared distance from every pixel of `region` to the nearest pixel of the region for which
 * `isFeature` holds (≥ FAR when there is none). Result is region-sized, row-major.
 */
function squaredDistances(
  mask: Uint8Array,
  width: number,
  region: Region,
  isFeature: (value: number) => boolean,
): Float64Array {
  const w = region.x1 - region.x0;
  const h = region.y1 - region.y0;
  const grid = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const from = (y + region.y0) * width + region.x0;
    for (let x = 0; x < w; x++) grid[y * w + x] = isFeature(mask[from + x]!) ? 0 : FAR;
  }
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x]!;
    edt1d(f, d, h, v, z);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y]!;
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[row + x]!;
    edt1d(f, d, w, v, z);
    for (let x = 0; x < w; x++) grid[row + x] = d[x]!;
  }
  return grid;
}

/** Anti-aliased rim coverage (0–127) of a pixel at squared distance `d2` > r² from the shape. */
function rimCoverage(d2: number, r: number): number {
  const c = r + 0.5 - Math.sqrt(d2);
  return c > 0 ? Math.round(c * 255) : 0;
}

function expandBy(mask: Uint8Array, width: number, height: number, r: number): Uint8Array {
  if (r === 0) return mask.slice();
  const out = new Uint8Array(mask.length);
  // Coverage reaches at most r + 0.5 px beyond the shape.
  const region = shapeRegion(mask, width, height, r + 1);
  if (!region) return out;
  const dist = squaredDistances(mask, width, region, (v) => v >= STRUCTURE_THRESHOLD);
  const w = region.x1 - region.x0;
  const r2 = r * r;
  for (let y = region.y0; y < region.y1; y++) {
    const src = (y - region.y0) * w;
    const dst = y * width + region.x0;
    for (let x = 0; x < w; x++) {
      const d2 = dist[src + x]!;
      out[dst + x] = d2 <= r2 ? 255 : rimCoverage(d2, r);
    }
  }
  return out;
}

function contractBy(mask: Uint8Array, width: number, height: number, r: number): Uint8Array {
  if (r === 0) return mask.slice();
  const out = new Uint8Array(mask.length);
  // One px of padding is enough: every pixel just outside the shape's bounds is an outside pixel,
  // and the nearest outside pixel is never farther than that ring.
  const region = shapeRegion(mask, width, height, 1);
  if (!region) return out;
  const dist = squaredDistances(mask, width, region, (v) => v < STRUCTURE_THRESHOLD);
  const w = region.x1 - region.x0;
  const r2 = r * r;
  for (let y = region.y0; y < region.y1; y++) {
    const src = (y - region.y0) * w;
    const dst = y * width + region.x0;
    for (let x = 0; x < w; x++) {
      if (mask[dst + x]! < STRUCTURE_THRESHOLD) continue;
      const d2 = dist[src + x]!;
      if (d2 > r2) out[dst + x] = 255 - rimCoverage(d2, r);
    }
  }
  return out;
}

/** Grows the selection by `radius` px (0–100, rounded) with a circular structuring element. */
export function expand(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  checkMask(mask, width, height);
  return expandBy(mask, width, height, clampInt(radius, MAX_MODIFY_RADIUS));
}

/** Shrinks the selection by `radius` px (0–100, rounded) with a circular structuring element. */
export function contract(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  checkMask(mask, width, height);
  return contractBy(mask, width, height, clampInt(radius, MAX_MODIFY_RADIUS));
}

/** Majority filter of the thresholded shape over a (2r+1)² window (r = 0–100, rounded). */
export function smooth(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  checkMask(mask, width, height);
  const r = clampInt(radius, MAX_MODIFY_RADIUS);
  if (r === 0) return mask.slice();
  const out = new Uint8Array(mask.length);
  // A pixel outside the shape's bounds never has a majority (at most r of 2r + 1 columns or rows
  // of its window can be inside), and past a 1-px ring every pixel is 0, which clamping repeats.
  const region = shapeRegion(mask, width, height, 1);
  if (!region) return out;
  const w = region.x1 - region.x0;
  const h = region.y1 - region.y0;

  // Horizontal running counts of inside pixels per (2r+1)-wide window, edges clamped.
  const rowCounts = new Uint16Array(w * h);
  const lastX = w - 1;
  for (let y = 0; y < h; y++) {
    const src = (y + region.y0) * width + region.x0;
    const inside = (x: number): number => (mask[src + x]! >= STRUCTURE_THRESHOLD ? 1 : 0);
    let sum = (r + 1) * inside(0);
    for (let i = 1; i <= r; i++) sum += inside(Math.min(i, lastX));
    for (let x = 0; x < w; x++) {
      rowCounts[y * w + x] = sum;
      sum += inside(Math.min(x + r + 1, lastX)) - inside(Math.max(x - r, 0));
    }
  }

  // Vertical running sums of the row counts, then majority of the (2r+1)² window.
  const majority = ((2 * r + 1) * (2 * r + 1) - 1) / 2;
  const sums = new Int32Array(w);
  const lastY = h - 1;
  for (let x = 0; x < w; x++) sums[x] = (r + 1) * rowCounts[x]!;
  for (let i = 1; i <= r; i++) {
    const row = Math.min(i, lastY) * w;
    for (let x = 0; x < w; x++) sums[x]! += rowCounts[row + x]!;
  }
  for (let y = 0; y < h; y++) {
    const dst = (y + region.y0) * width + region.x0;
    const add = Math.min(y + r + 1, lastY) * w;
    const sub = Math.max(y - r, 0) * w;
    for (let x = 0; x < w; x++) {
      if (sums[x]! > majority) out[dst + x] = 255;
      sums[x]! += rowCounts[add + x]! - rowCounts[sub + x]!;
    }
  }
  return out;
}

/**
 * The band of `borderWidth` px (0–200, rounded) straddling the selection edge:
 * expand(⌈w/2⌉) XOR contract(⌊w/2⌋). Width 0 selects nothing.
 */
export function border(
  mask: Uint8Array,
  width: number,
  height: number,
  borderWidth: number,
): Uint8Array {
  checkMask(mask, width, height);
  const bw = clampInt(borderWidth, MAX_BORDER_WIDTH);
  const out = new Uint8Array(mask.length);
  if (bw === 0) return out;
  const outer = expandBy(mask, width, height, Math.ceil(bw / 2));
  const inner = contractBy(mask, width, height, Math.floor(bw / 2));
  for (let i = 0; i < out.length; i++) {
    const e = outer[i]!;
    if (e === 0) continue;
    // Exact rounding of e · (255 − c) / 255.
    const t = e * (255 - inner[i]!) + 128;
    out[i] = (t + (t >> 8)) >> 8;
  }
  return out;
}
