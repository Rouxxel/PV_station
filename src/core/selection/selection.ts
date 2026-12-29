// Pixel selection maths: creation, combine modes, invert, feather and bounds.
//
// A `Selection` holds one 8-bit coverage value per document pixel (`alpha`, row-major,
// `alpha.length === width * height`) and `bounds`, the tight rectangle around non-zero coverage.
// An empty selection has zero-size bounds `{ x: 0, y: 0, width: 0, height: 0 }` (the document's
// "no selection" state is `Document.selection === null`).
//
// Every function returns a NEW selection and never mutates its inputs.
//
// Combine modes, on coverage normalised to [0, 1] (a = current selection, b = new shape):
//   new        b
//   add        max(a, b)            (Photoshop-like union; idempotent)
//   subtract   a · (1 − b)          (a full shape removes everything, a half-covered edge halves)
//   intersect  min(a, b)            (fuzzy-set intersection, the dual of `add`; idempotent)
// Byte results are rounded to nearest (`subtract` uses exact integer rounding of x / 255).
//
// Feather: Gaussian blur of the coverage with standard deviation σ = radius px (the Photoshop
// convention: a feather radius behaves like a Gaussian Blur radius), approximated by three
// separable box-blur passes (sizes chosen so the variances add up to σ², Kutskir/Wells) with
// running sums: O(n) per pass whatever the radius. Edges clamp (the border pixel repeats).

import type { PixelLayer, Rect, Selection } from '../document/types';

export type SelectionMode = 'new' | 'add' | 'subtract' | 'intersect';

/** Feather radius limit (PRD: 0–250 px). */
export const MAX_FEATHER_RADIUS = 250;

const EMPTY_BOUNDS: Readonly<Rect> = { x: 0, y: 0, width: 0, height: 0 };

function emptyBounds(): Rect {
  return { ...EMPTY_BOUNDS };
}

function checkSize(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`invalid selection size ${width}×${height}`);
  }
}

/** A selection with nothing selected. */
export function createEmptySelection(width: number, height: number): Selection {
  checkSize(width, height);
  return { width, height, alpha: new Uint8Array(width * height), bounds: emptyBounds() };
}

/** A selection covering the whole document (Select All). */
export function createFullSelection(width: number, height: number): Selection {
  checkSize(width, height);
  const alpha = new Uint8Array(width * height).fill(255);
  const bounds = alpha.length > 0 ? { x: 0, y: 0, width, height } : emptyBounds();
  return { width, height, alpha, bounds };
}

/**
 * Wraps a document-sized coverage array (e.g. from `rasterize*`) as a selection and computes its
 * bounds. The array is taken over, not copied: do not modify it afterwards.
 */
export function selectionFromAlpha(width: number, height: number, alpha: Uint8Array): Selection {
  checkSize(width, height);
  if (alpha.length !== width * height) {
    throw new RangeError(`alpha has ${alpha.length} values, expected ${width * height}`);
  }
  return { width, height, alpha, bounds: computeBounds(alpha, width, height) ?? emptyBounds() };
}

/** Tight bounds of `alpha > 0` within `region` (clipped to the document), or null when empty. */
function boundsWithin(alpha: Uint8Array, width: number, height: number, region: Rect): Rect | null {
  const rx0 = Math.max(0, region.x);
  const ry0 = Math.max(0, region.y);
  const rx1 = Math.min(width, region.x + region.width);
  const ry1 = Math.min(height, region.y + region.height);
  let minX = Infinity;
  let maxX = -1;
  let minY = -1;
  let maxY = -1;
  for (let y = ry0; y < ry1; y++) {
    const row = y * width;
    let first = -1;
    for (let x = rx0; x < rx1; x++) {
      if (alpha[row + x] !== 0) {
        first = x;
        break;
      }
    }
    if (first < 0) continue;
    if (minY < 0) minY = y;
    maxY = y;
    if (first < minX) minX = first;
    for (let x = rx1 - 1; x > maxX; x--) {
      if (alpha[row + x] !== 0) {
        maxX = x;
        break;
      }
    }
  }
  if (minY < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** Tight bounds of the pixels with non-zero coverage, or null when nothing is selected. */
export function computeBounds(alpha: Uint8Array, width: number, height: number): Rect | null {
  return boundsWithin(alpha, width, height, { x: 0, y: 0, width, height });
}

/** True when the selection is null or selects no pixel. */
export function isEmpty(selection: Selection | null): boolean {
  return !selection || selection.bounds.width <= 0 || selection.bounds.height <= 0;
}

function withAlpha(source: Selection, alpha: Uint8Array, region: Rect | null): Selection {
  const bounds = region ? boundsWithin(alpha, source.width, source.height, region) : null;
  return { width: source.width, height: source.height, alpha, bounds: bounds ?? emptyBounds() };
}

function rectIntersection(a: Rect, b: Rect): Rect | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

function rectUnion(a: Rect, b: Rect): Rect {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function copySelection(selection: Selection): Selection {
  return {
    width: selection.width,
    height: selection.height,
    alpha: selection.alpha.slice(),
    bounds: { ...selection.bounds },
  };
}

/** Exact round(x / 255) for 0 ≤ x ≤ 255 · 255. */
function div255(x: number): number {
  const t = x + 128;
  return ((t >> 8) + t) >> 8;
}

/**
 * Combines `shape` into `base` with a selection mode (see the module header for the formulas).
 * A null `base` counts as an empty selection. Both must have the same size.
 */
export function combine(base: Selection | null, shape: Selection, mode: SelectionMode): Selection {
  if (base && (base.width !== shape.width || base.height !== shape.height)) {
    throw new RangeError(
      `selection sizes differ: ${base.width}×${base.height} vs ${shape.width}×${shape.height}`,
    );
  }
  const { width, height } = shape;
  if (mode === 'new' || (mode === 'add' && isEmpty(base))) return copySelection(shape);
  if (!base || isEmpty(base)) return createEmptySelection(width, height);
  if (mode === 'add' && isEmpty(shape)) return copySelection(base);

  const a = base.alpha;
  const b = shape.alpha;
  const overlap = rectIntersection(base.bounds, shape.bounds);
  switch (mode) {
    case 'add': {
      const out = a.slice();
      const r = shape.bounds;
      for (let y = r.y; y < r.y + r.height; y++) {
        for (let i = y * width + r.x, end = i + r.width; i < end; i++) {
          if (b[i]! > out[i]!) out[i] = b[i]!;
        }
      }
      return { width, height, alpha: out, bounds: rectUnion(base.bounds, shape.bounds) };
    }
    case 'subtract': {
      const out = a.slice();
      if (!overlap) return { width, height, alpha: out, bounds: { ...base.bounds } };
      for (let y = overlap.y; y < overlap.y + overlap.height; y++) {
        for (let i = y * width + overlap.x, end = i + overlap.width; i < end; i++) {
          if (b[i] !== 0) out[i] = div255(out[i]! * (255 - b[i]!));
        }
      }
      return withAlpha(base, out, base.bounds);
    }
    case 'intersect': {
      const out = new Uint8Array(width * height);
      if (!overlap) return withAlpha(base, out, null);
      for (let y = overlap.y; y < overlap.y + overlap.height; y++) {
        for (let i = y * width + overlap.x, end = i + overlap.width; i < end; i++) {
          out[i] = a[i]! < b[i]! ? a[i]! : b[i]!;
        }
      }
      return withAlpha(base, out, overlap);
    }
    default: {
      const unknown: never = mode;
      throw new Error(`unknown selection mode ${String(unknown)}`);
    }
  }
}

/** Inverts the coverage (255 − alpha) of every pixel. */
export function invert(selection: Selection): Selection {
  const { width, height } = selection;
  const src = selection.alpha;
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = 255 - src[i]!;
  return withAlpha(selection, out, { x: 0, y: 0, width, height });
}

/** Box widths (odd) of `passes` box blurs whose combined variance approximates σ². */
export function boxSizesForGauss(sigma: number, passes = 3): number[] {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / passes + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal =
    (12 * sigma * sigma - passes * wl * wl - 4 * passes * wl - 3 * passes) / (-4 * wl - 4);
  const m = Math.min(passes, Math.max(0, Math.round(mIdeal)));
  const sizes: number[] = [];
  for (let i = 0; i < passes; i++) sizes.push(i < m ? wl : wu);
  return sizes;
}

/** Horizontal box blur (radius r, clamped edges) of a w×h float image. */
function boxBlurH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const scale = 1 / (2 * r + 1);
  const last = w - 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = (r + 1) * src[row]!;
    for (let i = 1; i <= r; i++) sum += src[row + Math.min(i, last)]!;
    for (let x = 0; x < w; x++) {
      dst[row + x] = sum * scale;
      sum += src[row + Math.min(x + r + 1, last)]! - src[row + Math.max(x - r, 0)]!;
    }
  }
}

/** Vertical box blur (radius r, clamped edges), row by row with per-column running sums. */
function boxBlurV(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
  r: number,
  sums: Float64Array,
): void {
  const scale = 1 / (2 * r + 1);
  const last = h - 1;
  for (let x = 0; x < w; x++) sums[x] = (r + 1) * src[x]!;
  for (let i = 1; i <= r; i++) {
    const row = Math.min(i, last) * w;
    for (let x = 0; x < w; x++) sums[x]! += src[row + x]!;
  }
  for (let y = 0; y < h; y++) {
    const out = y * w;
    const add = Math.min(y + r + 1, last) * w;
    const sub = Math.max(y - r, 0) * w;
    for (let x = 0; x < w; x++) {
      dst[out + x] = sums[x]! * scale;
      sums[x]! += src[add + x]! - src[sub + x]!;
    }
  }
}

/**
 * Feathers the selection by `radius` document px (clamped to 0–250; σ = radius, three box-blur
 * passes). Radius 0 returns an identical copy. Only the bounds plus the blur reach are processed.
 */
export function feather(selection: Selection, radius: number): Selection {
  const r = Math.min(MAX_FEATHER_RADIUS, Math.max(0, Number.isFinite(radius) ? radius : 0));
  if (r === 0 || isEmpty(selection)) return copySelection(selection);
  const radii = boxSizesForGauss(r).map((size) => (size - 1) / 2);
  const reach = radii.reduce((sum, v) => sum + v, 0);
  if (reach === 0) return copySelection(selection);

  const { width, height, bounds } = selection;
  // Outside the region the blur stays 0, so region edges either are canvas edges (where
  // clamping is the intended behaviour) or remain 0 through every pass.
  const x0 = Math.max(0, bounds.x - reach);
  const y0 = Math.max(0, bounds.y - reach);
  const x1 = Math.min(width, bounds.x + bounds.width + reach);
  const y1 = Math.min(height, bounds.y + bounds.height + reach);
  const w = x1 - x0;
  const h = y1 - y0;

  const a = new Float32Array(w * h);
  const b = new Float32Array(w * h);
  const src = selection.alpha;
  for (let y = 0; y < h; y++) {
    const from = (y + y0) * width + x0;
    for (let x = 0; x < w; x++) a[y * w + x] = src[from + x]!;
  }
  const sums = new Float64Array(w);
  for (const pr of radii) {
    if (pr === 0) continue;
    boxBlurH(a, b, w, h, pr);
    boxBlurV(b, a, w, h, pr, sums);
  }

  const out = new Uint8Array(width * height);
  for (let y = 0; y < h; y++) {
    const to = (y + y0) * width + x0;
    for (let x = 0; x < w; x++) {
      const v = Math.round(a[y * w + x]!);
      out[to + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return withAlpha(selection, out, { x: x0, y: y0, width: w, height: h });
}

/**
 * The selection's coverage in a target's own pixels (`width × height` bytes, the target placed at
 * `offsetX/offsetY` in the document); pixels outside the document get 0. A document-sized target
 * at 0,0 shares the selection's array.
 */
export function selectionClip(
  selection: Selection,
  target: Pick<PixelLayer, 'width' | 'height' | 'offsetX' | 'offsetY'>,
): Uint8Array {
  const { width, height, offsetX, offsetY } = target;
  if (offsetX === 0 && offsetY === 0 && width === selection.width && height === selection.height) {
    return selection.alpha;
  }
  const clip = new Uint8Array(width * height);
  const x0 = Math.max(0, -offsetX);
  const x1 = Math.min(width, selection.width - offsetX);
  if (x1 <= x0) return clip;
  for (let y = 0; y < height; y++) {
    const docY = y + offsetY;
    if (docY < 0 || docY >= selection.height) continue;
    const from = docY * selection.width + offsetX;
    clip.set(selection.alpha.subarray(from + x0, from + x1), y * width + x0);
  }
  return clip;
}
