// CPU reference implementation of the four adjustment types. This file is the correctness
// oracle: the GPU shaders (`render/shaders/adjustments.glsl.ts`) and every GPU-vs-CPU test
// are judged against the exact maths documented here, so clarity wins over speed.
//
// Input is STRAIGHT (un-premultiplied) RGB. The per-pixel functions take r, g, b as floats
// in 0..255 space and return adjusted floats in 0..255 space, clamped but NOT rounded — all
// maths happen in float64 and rounding happens exactly once, at the end, when bytes are
// written. `adjustBlock` performs that single rounding with `Math.round` (half up), because
// assigning a float to a Uint8ClampedArray rounds half to even, which is not what we specify.
// Alpha is never touched: the functions return RGB only and `adjustBlock` copies alpha bytes
// verbatim.
//
// The exception to "no intermediate rounding" is Curves, which is DEFINED through byte LUTs
// (matching the GPU's 256-texel LUT textures): each LUT application quantizes input to the
// nearest integer index (`Math.round`) and outputs an integer entry. Chaining the master and
// per-channel LUTs therefore re-quantizes only already-integer values, which is exact.

import { buildCurveLut } from './curves';
import type { CoreAdjustmentParams } from '../document/types';
import type {
  CurvesParams,
  ExposureParams,
  HslParams,
  HslRangeName,
  LevelsChannel,
  LevelsParams,
} from './types';

export type Rgb = readonly [number, number, number];

function clamp255(value: number): number {
  return Math.min(255, Math.max(0, value));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

// ---------------------------------------------------------------------------
// HSL
// ---------------------------------------------------------------------------
//
// Exact maths (r, g, b floats in 0..255):
//
// 1. Convert to HSL with the standard cylindrical model in [0,1] colour space:
//      max = max(r,g,b)/255, min = min(r,g,b)/255, delta = max − min
//      L = (max + min) / 2
//      S = delta === 0 ? 0 : delta / (1 − |2L − 1|)
//      H = 0                                                        if delta === 0
//        = 60 · (((g−b)/delta) mod 6)         — in [0,360) —        if max is r
//        = 60 · ((b−r)/delta + 2)                                   if max is g
//        = 60 · ((r−g)/delta + 4)                                   if max is b
//    H in degrees [0, 360); S, L in [0, 1]. Greys have H = 0, which is harmless:
//    scaling S = 0 keeps them grey whatever the hue rotation.
//
// 2. Combine master and per-range adjustments into single total deltas, computed from the
//    ORIGINAL hue (simultaneous application — there is no ordering between master and ranges):
//      hueShift   = master.hue        + Σ over ranges of weight_r(H) · ranges[r].hue
//      satShift   = master.saturation + Σ over ranges of weight_r(H) · ranges[r].saturation
//      lightShift = master.lightness  + Σ over ranges of weight_r(H) · ranges[r].lightness
//
//    The six ranges are centered on the hue circle per Photoshop:
//      reds 0°, yellows 60°, greens 120°, cyans 180°, blues 240°, magentas 300°.
//    `weight` is a trapezoid of the angular distance d = |H − center| on the circle:
//      d ≤ 15°        → 1   (full-strength plateau around the center)
//      15° < d < 45°  → (45 − d) / 30   (linear falloff at the range edges)
//      d ≥ 45°        → 0
//    Adjacent centers are 60° apart, so neighbouring falloffs overlap in the 15°..45° bands
//    and every hue is covered by at least one range, while opposite hues (e.g. red vs cyan,
//    d = 180°) never affect each other.
//
// 3. Apply the totals:
//      H′ = (H + hueShift) mod 360                        (positive hue rotates red → yellow → green)
//      S′ = clamp01(S · max(0, 1 + satShift / 100))       (scaling; the factor is floored at 0
//      L′ = clamp01(L · max(0, 1 + lightShift / 100))      because combined shifts can pass −100)
//
// 4. Convert back with the inverse cylindrical model:
//      C = (1 − |2L′ − 1|) · S′
//      X = C · (1 − |(H′/60 mod 2) − 1|)
//      m = L′ − C/2
//      sector of H′/60 picks (r,g,b) ∈ {(C,X,0),(X,C,0),(0,C,X),(0,X,C),(X,0,C),(C,0,X)} + m
//    scaled back to 0..255 and clamped. No rounding here — the caller rounds once at the end.

const HSL_RANGE_CENTERS: Record<HslRangeName, number> = {
  reds: 0,
  yellows: 60,
  greens: 120,
  cyans: 180,
  blues: 240,
  magentas: 300,
};

/** Plateau half-width and falloff end of the per-range weight trapezoid, in degrees. */
const HSL_RANGE_PLATEAU = 15;
const HSL_RANGE_FALLOFF_END = 45;

/** Angular distance between two hues on the circle, in [0, 180]. */
function hueDistance(a: number, b: number): number {
  const diff = ((((a - b + 180) % 360) + 360) % 360) - 180;
  return Math.abs(diff);
}

/** Trapezoidal range weight: 1 within ±15° of the center, linear falloff to 0 at ±45°. */
export function hslRangeWeight(hue: number, center: number): number {
  const d = hueDistance(hue, center);
  if (d <= HSL_RANGE_PLATEAU) return 1;
  if (d >= HSL_RANGE_FALLOFF_END) return 0;
  return (HSL_RANGE_FALLOFF_END - d) / (HSL_RANGE_FALLOFF_END - HSL_RANGE_PLATEAU);
}

/** RGB in 0..255 → HSL with H in degrees [0,360), S and L in [0,1]. Exact cylindrical model. */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return [0, 0, l];
  const s = delta / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === rn) h = 60 * (((gn - bn) / delta) % 6);
  else if (max === gn) h = 60 * ((bn - rn) / delta + 2);
  else h = 60 * ((rn - gn) / delta + 4);
  return [((h % 360) + 360) % 360, s, l];
}

/** HSL (H degrees, S/L in [0,1]) → RGB floats in 0..255. Inverse of `rgbToHsl`. */
function hslToRgb(h: number, s: number, l: number): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const sector = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((sector % 2) - 1));
  const m = l - c / 2;
  let rgb: [number, number, number];
  if (sector < 1) rgb = [c, x, 0];
  else if (sector < 2) rgb = [x, c, 0];
  else if (sector < 3) rgb = [0, c, x];
  else if (sector < 4) rgb = [0, x, c];
  else if (sector < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [(rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255];
}

/** HSL adjustment of one straight pixel; see the module header for the exact maths. */
export function applyHsl(r: number, g: number, b: number, params: HslParams): Rgb {
  const [h, s, l] = rgbToHsl(r, g, b);
  let hueShift = params.master.hue;
  let satShift = params.master.saturation;
  let lightShift = params.master.lightness;
  for (const name of Object.keys(HSL_RANGE_CENTERS) as HslRangeName[]) {
    const weight = hslRangeWeight(h, HSL_RANGE_CENTERS[name]);
    if (weight === 0) continue;
    const range = params.ranges[name];
    hueShift += weight * range.hue;
    satShift += weight * range.saturation;
    lightShift += weight * range.lightness;
  }
  const h2 = (((h + hueShift) % 360) + 360) % 360;
  const s2 = clamp01(s * Math.max(0, 1 + satShift / 100));
  const l2 = clamp01(l * Math.max(0, 1 + lightShift / 100));
  const [r2, g2, b2] = hslToRgb(h2, s2, l2);
  return [clamp255(r2), clamp255(g2), clamp255(b2)];
}

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------
//
// Exact maths for ONE pass with channel params (inBlack, inWhite, gamma, outBlack, outWhite)
// on a float input v in 0..255:
//
//   t   = clamp01((v − inBlack) / (inWhite − inBlack))   — input black/white remap;
//         if inWhite ≤ inBlack this is a step function: v ≤ inBlack → 0, otherwise 1
//         (the UI keeps inWhite > inBlack, but the reference never divides by zero)
//   t′  = t ^ (1 / gamma)                                — gamma > 1 brightens midtones
//   out = outBlack + t′ · (outWhite − outBlack)          — output black/white remap
//
// Pass order per pixel: the master `rgb` channel first, then the per-channel pass, each pass
// feeding the next. The result is clamped to [0, 255] but not rounded.

function applyLevelsChannel(v: number, channel: LevelsChannel): number {
  const { inBlack, inWhite, gamma, outBlack, outWhite } = channel;
  const span = inWhite - inBlack;
  const t = span > 0 ? clamp01((v - inBlack) / span) : v <= inBlack ? 0 : 1;
  const corrected = Math.pow(t, 1 / gamma);
  return outBlack + corrected * (outWhite - outBlack);
}

/** Levels adjustment of one straight pixel; see the module header for the exact maths. */
export function applyLevels(r: number, g: number, b: number, params: LevelsParams): Rgb {
  const apply = (v: number, channel: LevelsChannel): number =>
    applyLevelsChannel(applyLevelsChannel(v, params.rgb), channel);
  return [clamp255(apply(r, params.r)), clamp255(apply(g, params.g)), clamp255(apply(b, params.b))];
}

// ---------------------------------------------------------------------------
// Curves
// ---------------------------------------------------------------------------
//
// Exact maths: each channel's value v (float, 0..255) goes through
//   1. the master `rgb` LUT, then
//   2. the per-channel LUT,
// both built with `buildCurveLut` (Fritsch–Carlson monotone cubic through the control points,
// see curves.ts). LUT application is: index = clamp(Math.round(v), 0, 255); out = lut[index].
// Byte inputs therefore hit their exact entry; fractional inputs quantize to the nearest
// index. LUT entries are integers, so the second pass re-quantizes an integer — exact.

function lutLookup(lut: Uint8Array, v: number): number {
  const index = Math.min(255, Math.max(0, Math.round(v)));
  return lut[index]!;
}

/** Curves adjustment of one straight pixel; see the module header for the exact maths. */
export function applyCurves(r: number, g: number, b: number, params: CurvesParams): Rgb {
  const luts = curveLuts(params);
  return [
    lutLookup(luts.r, lutLookup(luts.rgb, r)),
    lutLookup(luts.g, lutLookup(luts.rgb, g)),
    lutLookup(luts.b, lutLookup(luts.rgb, b)),
  ];
}

interface CurveLuts {
  rgb: Uint8Array;
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
}

function curveLuts(params: CurvesParams): CurveLuts {
  return {
    rgb: buildCurveLut(params.rgb),
    r: buildCurveLut(params.r),
    g: buildCurveLut(params.g),
    b: buildCurveLut(params.b),
  };
}

// ---------------------------------------------------------------------------
// Exposure
// ---------------------------------------------------------------------------
//
// Exact maths on a float input v in 0..255, applied identically to r, g and b:
//
//   x   = (v / 255) · 2^exposure + offset      — exposure is a gain in EV (2^EV), offset is
//                                                added AFTER the multiplication, in 0..1 space
//   x′  = clamp01(x)                           — negative or super-white values are clamped
//                                                BEFORE the fractional power (NaN otherwise)
//   out = 255 · x′^(1 / gamma)                 — gamma > 1 brightens, same convention as Levels
//
// The result is clamped to [0, 255] but not rounded. At exposure ±20 EV the gain is 2^±20,
// which clamping keeps finite.

/** Exposure adjustment of one straight pixel; see the module header for the exact maths. */
export function applyExposure(r: number, g: number, b: number, params: ExposureParams): Rgb {
  const gain = Math.pow(2, params.exposure);
  const apply = (v: number): number => {
    const x = (v / 255) * gain + params.offset;
    return clamp255(255 * Math.pow(clamp01(x), 1 / params.gamma));
  };
  return [apply(r), apply(g), apply(b)];
}

// ---------------------------------------------------------------------------
// Block application
// ---------------------------------------------------------------------------

/**
 * Apply one adjustment layer's params to a straight RGBA8 block (`length % 4 === 0`),
 * returning a NEW Uint8ClampedArray — the input is never mutated.
 *
 * Colour channels pass through the per-pixel float maths of this file and are rounded exactly
 * once at the end with `Math.round` (half up — Uint8ClampedArray assignment would round half
 * to even). Alpha bytes are copied verbatim. Throws a RangeError on a misaligned block.
 */
export function adjustBlock(
  pixels: Uint8ClampedArray | Uint8Array,
  adjustment: CoreAdjustmentParams,
): Uint8ClampedArray {
  if (pixels.length % 4 !== 0) {
    throw new RangeError(`Pixel block length ${pixels.length} is not a multiple of 4`);
  }
  // Everything per-block is hoisted into one per-pixel closure (curves LUTs are built once
  // per block, not once per pixel).
  let perPixel: (x: number, y: number, z: number) => Rgb;
  switch (adjustment.type) {
    case 'curves': {
      const luts = curveLuts(adjustment.params);
      perPixel = (x, y, z) => [
        lutLookup(luts.r, lutLookup(luts.rgb, x)),
        lutLookup(luts.g, lutLookup(luts.rgb, y)),
        lutLookup(luts.b, lutLookup(luts.rgb, z)),
      ];
      break;
    }
    case 'hsl': {
      const params = adjustment.params;
      perPixel = (x, y, z) => applyHsl(x, y, z, params);
      break;
    }
    case 'levels': {
      const params = adjustment.params;
      perPixel = (x, y, z) => applyLevels(x, y, z, params);
      break;
    }
    case 'exposure': {
      const params = adjustment.params;
      perPixel = (x, y, z) => applyExposure(x, y, z, params);
      break;
    }
  }
  const out = new Uint8ClampedArray(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = perPixel(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
    // Single rounding at the very end, half up.
    out[i] = Math.round(r);
    out[i + 1] = Math.round(g);
    out[i + 2] = Math.round(b);
    out[i + 3] = pixels[i + 3]!;
  }
  return out;
}
