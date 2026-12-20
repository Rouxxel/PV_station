/**
 * CPU reference resamplers (Nearest, Bilinear, Bicubic Catmull-Rom) and the affine helpers that
 * build their maps. These functions define correctness for the GPU pass in
 * `src/render/shaders/resample.glsl.ts`, which repeats the same maths line by line.
 *
 * Conventions:
 * - Source pixel `(i, j)` covers `[i, i+1) × [j, j+1)`; its centre is `(i + 0.5, j + 0.5)`.
 * - `resample` takes the INVERSE map: destination coordinates → source coordinates. Each
 *   destination pixel is sampled at its centre `(x + 0.5, y + 0.5)` mapped through it.
 * - The map helpers (`scaleMap`, `rotateMap`, `affineFromTransform`) build FORWARD maps
 *   (source → destination); pass them through `invertMat3` before resampling.
 * - Colour is interpolated in premultiplied float space (no dark fringes at alpha edges) and
 *   converted back with the readback rule: a rounded alpha byte of 0 gives colour 0.
 * - Samples outside the source are transparent (clamp-to-transparent, never edge-extend).
 * - Positive angles turn clockwise on screen (y points down).
 */

import { toStraightRgba8 } from '../compositing/reference.ts';
import type { Mat3, Point } from './viewport.ts';

export type ResampleMethod = 'nearest' | 'bilinear' | 'bicubic';

export const RESAMPLE_METHODS: readonly ResampleMethod[] = Object.freeze([
  'nearest',
  'bilinear',
  'bicubic',
]);

/**
 * Nearest picks `floor(u + NEAREST_EPSILON)`. A destination centre that lands exactly on a
 * source pixel edge (common with rational scales such as 2.5×) then picks the same texel in
 * float64 (CPU) and float32 (GPU) maths, instead of depending on the last bit of rounding.
 */
export const NEAREST_EPSILON = 1 / 1024;

/** Catmull-Rom (cubic convolution with a = −0.5). */
export const BICUBIC_A = -0.5;

export const IDENTITY_MAT3: Mat3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]) as Mat3;

// --- matrices ------------------------------------------------------------------------------

/** `a · b` (apply `b` first, then `a`), column-major affine matrices. */
export function multiplyMat3(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[3] * b[1],
    a[1] * b[0] + a[4] * b[1],
    0,
    a[0] * b[3] + a[3] * b[4],
    a[1] * b[3] + a[4] * b[4],
    0,
    a[0] * b[6] + a[3] * b[7] + a[6],
    a[1] * b[6] + a[4] * b[7] + a[7],
    1,
  ];
}

/** Inverse of an affine `Mat3` (the bottom row is assumed to be 0 0 1). Throws when singular. */
export function invertMat3(m: Mat3): Mat3 {
  const [a, b, , c, d, , tx, ty] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new RangeError('Matrix is not invertible.');
  }
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  return [ia, ib, 0, ic, id, 0, -(ia * tx + ic * ty), -(ib * tx + id * ty), 1];
}

export function translateMap(tx: number, ty: number): Mat3 {
  return [1, 0, 0, 0, 1, 0, tx, ty, 1];
}

/** Forward scale about `origin` (default the top-left corner, as Image Size uses). */
export function scaleMap(sx: number, sy: number = sx, origin: Point = { x: 0, y: 0 }): Mat3 {
  return [sx, 0, 0, 0, sy, 0, origin.x * (1 - sx), origin.y * (1 - sy), 1];
}

/** Forward rotation by `angleDeg` (clockwise on screen) about `about`. */
export function rotateMap(angleDeg: number, about: Point = { x: 0, y: 0 }): Mat3 {
  const [cos, sin] = cosSin(angleDeg);
  return [
    cos,
    sin,
    0,
    -sin,
    cos,
    0,
    about.x - cos * about.x + sin * about.y,
    about.y - sin * about.x - cos * about.y,
    1,
  ];
}

export interface AffineTransform {
  readonly translate?: Point;
  /** Uniform factor or per-axis factors; negative values flip. */
  readonly scale?: number | Point;
  /** Degrees, clockwise on screen. */
  readonly rotate?: number;
  /** Shear angles in degrees: `x` slants columns, `y` slants rows. */
  readonly skew?: Point;
}

/**
 * Forward matrix `translate · rotate · skew · scale` (scale applied first), all about the
 * origin; compose with `translateMap` to work about another point.
 */
export function affineFromTransform(t: AffineTransform): Mat3 {
  const scale = t.scale ?? 1;
  const sx = typeof scale === 'number' ? scale : scale.x;
  const sy = typeof scale === 'number' ? scale : scale.y;
  const skew: Mat3 = [
    1,
    Math.tan(((t.skew?.y ?? 0) * Math.PI) / 180),
    0,
    Math.tan(((t.skew?.x ?? 0) * Math.PI) / 180),
    1,
    0,
    0,
    0,
    1,
  ];
  let m = multiplyMat3(skew, scaleMap(sx, sy));
  m = multiplyMat3(rotateMap(t.rotate ?? 0), m);
  return multiplyMat3(translateMap(t.translate?.x ?? 0, t.translate?.y ?? 0), m);
}

/** Cosine and sine of an angle in degrees, exact at multiples of 90°. */
function cosSin(angleDeg: number): [number, number] {
  const quarter = angleDeg / 90;
  if (Number.isInteger(quarter)) {
    const table: [number, number][] = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ];
    return table[((quarter % 4) + 4) % 4]!;
  }
  const rad = (angleDeg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

// --- kernels -------------------------------------------------------------------------------

/** Catmull-Rom weights of the taps at offsets −1, 0, +1, +2 for a fraction `t` in [0, 1). */
export function cubicWeights(t: number): [number, number, number, number] {
  const a = BICUBIC_A;
  const t2 = t * t;
  const t3 = t2 * t;
  return [
    a * t3 - 2 * a * t2 + a * t,
    (a + 2) * t3 - (a + 3) * t2 + 1,
    -(a + 2) * t3 + (2 * a + 3) * t2 - a * t,
    -a * t3 + a * t2,
  ];
}

/** `cubicWeights` written into `out` (no allocation in the per-pixel loop). */
function writeCubicWeights(t: number, out: Float64Array): void {
  const a = BICUBIC_A;
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = a * t3 - 2 * a * t2 + a * t;
  out[1] = (a + 2) * t3 - (a + 3) * t2 + 1;
  out[2] = -(a + 2) * t3 + (2 * a + 3) * t2 - a * t;
  out[3] = -a * t3 + a * t2;
}

// --- resampling ----------------------------------------------------------------------------

/**
 * Resamples straight RGBA8 pixels. `inverseMap` maps destination coordinates to source
 * coordinates (see the module comment). Returns straight RGBA8 of `dstW × dstH`.
 */
export function resample(
  src: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  inverseMap: Mat3,
  method: ResampleMethod,
): Uint8ClampedArray {
  assertSize(srcW, srcH, 'source');
  assertSize(dstW, dstH, 'destination');
  if (src.length !== srcW * srcH * 4) {
    throw new RangeError(`Expected ${srcW * srcH * 4} source values, got ${src.length}.`);
  }
  const premultiplied = new Float64Array(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3]! / 255;
    premultiplied[i] = (src[i]! / 255) * a;
    premultiplied[i + 1] = (src[i + 1]! / 255) * a;
    premultiplied[i + 2] = (src[i + 2]! / 255) * a;
    premultiplied[i + 3] = a;
  }
  const out = new Float64Array(dstW * dstH * 4);
  sampleAll(premultiplied, 4, srcW, srcH, out, dstW, dstH, inverseMap, method);
  for (let i = 0; i < out.length; i += 4) {
    // Clamp to a valid premultiplied colour: alpha to [0, 1], colour to [0, alpha]. Only the
    // negative lobes of Catmull-Rom can leave this range.
    const a = clamp01(out[i + 3]!);
    out[i + 3] = a;
    out[i] = clamp(out[i]!, 0, a);
    out[i + 1] = clamp(out[i + 1]!, 0, a);
    out[i + 2] = clamp(out[i + 2]!, 0, a);
  }
  return toStraightRgba8(out);
}

/** `resample` for 8-bit single-channel data (masks, selections); outside samples are 0. */
export function resampleAlpha(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  inverseMap: Mat3,
  method: ResampleMethod,
): Uint8Array {
  assertSize(srcW, srcH, 'source');
  assertSize(dstW, dstH, 'destination');
  if (src.length !== srcW * srcH) {
    throw new RangeError(`Expected ${srcW * srcH} source values, got ${src.length}.`);
  }
  const values = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) values[i] = src[i]! / 255;
  const out = new Float64Array(dstW * dstH);
  sampleAll(values, 1, srcW, srcH, out, dstW, dstH, inverseMap, method);
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = Math.round(clamp01(out[i]!) * 255);
  return bytes;
}

function sampleAll(
  src: Float64Array,
  channels: 1 | 4,
  srcW: number,
  srcH: number,
  out: Float64Array,
  dstW: number,
  dstH: number,
  m: Mat3,
  method: ResampleMethod,
): void {
  const xs = new Int32Array(4);
  const ys = new Int32Array(4);
  const wx = new Float64Array(4);
  const wy = new Float64Array(4);
  for (let y = 0; y < dstH; y++) {
    const cy = y + 0.5;
    for (let x = 0; x < dstW; x++) {
      const cx = x + 0.5;
      const u = m[0] * cx + m[3] * cy + m[6];
      const v = m[1] * cx + m[4] * cy + m[7];
      const o = (y * dstW + x) * channels;
      let taps: number;
      if (method === 'nearest') {
        taps = 1;
        xs[0] = Math.floor(u + NEAREST_EPSILON);
        ys[0] = Math.floor(v + NEAREST_EPSILON);
        wx[0] = 1;
        wy[0] = 1;
      } else {
        // Pixel centres sit at +0.5: shift so integer coordinates hit texel centres.
        const fx = u - 0.5;
        const fy = v - 0.5;
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        const tx = fx - ix;
        const ty = fy - iy;
        if (method === 'bilinear') {
          taps = 2;
          xs[0] = ix;
          xs[1] = ix + 1;
          ys[0] = iy;
          ys[1] = iy + 1;
          wx[0] = 1 - tx;
          wx[1] = tx;
          wy[0] = 1 - ty;
          wy[1] = ty;
        } else {
          taps = 4;
          writeCubicWeights(tx, wx);
          writeCubicWeights(ty, wy);
          for (let k = 0; k < 4; k++) {
            xs[k] = ix - 1 + k;
            ys[k] = iy - 1 + k;
          }
        }
      }
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let j = 0; j < taps; j++) {
        const sy = ys[j]!;
        if (sy < 0 || sy >= srcH) continue; // outside rows are transparent
        const weightY = wy[j]!;
        for (let i = 0; i < taps; i++) {
          const sx = xs[i]!;
          if (sx < 0 || sx >= srcW) continue;
          const w = weightY * wx[i]!;
          if (w === 0) continue;
          const s = (sy * srcW + sx) * channels;
          r += w * src[s]!;
          if (channels === 4) {
            g += w * src[s + 1]!;
            b += w * src[s + 2]!;
            a += w * src[s + 3]!;
          }
        }
      }
      out[o] = r;
      if (channels === 4) {
        out[o + 1] = g;
        out[o + 2] = b;
        out[o + 3] = a;
      }
    }
  }
}

function assertSize(width: number, height: number, label: string): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`${label} size must be positive integers, got ${width}x${height}.`);
  }
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}
