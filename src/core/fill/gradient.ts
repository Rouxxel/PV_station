// CPU reference of the Gradient tool (PRD §2.5): the parameter `t` of every pixel, the colour at
// `t`, and the block composite. The GPU fill pass (`src/render/shaders/fill.glsl.ts`, sources
// `gradientLinear` / `gradientRadial`) mirrors it line by line.
//
// Geometry (target pixel space, pixel centres at +0.5):
//   linear: t = clamp(((p − start) · d) / (d · d), 0, 1),  d = end − start
//   radial: t = clamp(|p − start| / |d|, 0, 1)
// A zero-length drag (start = end) gives t = 1 everywhere (the tool never applies one).
//
// Colour: two straight sRGB stops with alpha, from (t = 0) and to (t = 1). Interpolation is done
// on premultiplied values and converted back to straight colour:
//   a = mix(a0, a1, t),  c = mix(c0·a0, c1·a1, t) / a   (c = mix(c0, c1, t) when a = 0)
// With two opaque stops this is plain straight interpolation; with a transparent stop it keeps
// the transparent stop's colour from darkening the ramp (no dark fringes). FG→Transparent uses
// the foreground colour at alpha 0 as its second stop, so its colour stays the foreground.
// Reverse swaps the stops.
//
// Composite: as for Fill (`compositeBlock` in fillReference.ts): effective alpha =
// opacity · stop alpha · coverage, then the blend mode. On masks the source paints the
// (unrounded) Rec. 601 luminance of the interpolated colour.

import type { BlendMode } from '../document/types';
import { compositeBlock, type FillBlock, type FillRgb, type SolidFill } from './fillReference';

export type GradientShape = 'linear' | 'radial';

/** Colour option of the tool: foreground → background or foreground → transparent. */
export type GradientColors = 'fg-bg' | 'fg-transparent';

/** Straight sRGB colour 0–255 and alpha 0–255. */
export type FillRgba = readonly [number, number, number, number];

export interface GradientPoint {
  x: number;
  y: number;
}

/** A gradient in the pixel space of the target it is applied to. */
export interface GradientSpec {
  shape: GradientShape;
  start: GradientPoint;
  end: GradientPoint;
  /** Colour at t = 0. */
  from: FillRgba;
  /** Colour at t = 1. */
  to: FillRgba;
}

/** A gradient fill of a block (the counterpart of `SolidFill`). */
export interface GradientFill {
  gradient: GradientSpec;
  /** 0–1. */
  opacity: number;
  blendMode: BlendMode;
  /** Position of the block's top-left pixel in the target (default 0, 0). */
  origin?: GradientPoint;
}

/** Any fill a fill engine composites onto a block. */
export type BlockFill = SolidFill | GradientFill;

export function isGradientFill(fill: BlockFill): fill is GradientFill {
  return 'gradient' in fill;
}

/** The two stops for the tool's colour option; `reverse` swaps them. */
export function gradientStops(
  fg: FillRgb,
  bg: FillRgb,
  colors: GradientColors,
  reverse: boolean,
): [FillRgba, FillRgba] {
  const from: FillRgba = [fg[0], fg[1], fg[2], 255];
  const to: FillRgba = colors === 'fg-bg' ? [bg[0], bg[1], bg[2], 255] : [fg[0], fg[1], fg[2], 0];
  return reverse ? [to, from] : [from, to];
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/** The gradient parameter (0–1) at point (x, y) of the target (pass pixel centres). */
export function gradientT(
  spec: Pick<GradientSpec, 'shape' | 'start' | 'end'>,
  x: number,
  y: number,
): number {
  const dx = spec.end.x - spec.start.x;
  const dy = spec.end.y - spec.start.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return 1;
  const px = x - spec.start.x;
  const py = y - spec.start.y;
  if (spec.shape === 'linear') return clamp01((px * dx + py * dy) / len2);
  return clamp01(Math.sqrt(px * px + py * py) / Math.sqrt(len2));
}

/**
 * Straight colour (0–1) and alpha (0–1) at `t`, interpolated premultiplied; written to
 * `out[0..3]` and the colour's luminance to `out[4]`.
 */
export function gradientColorAt(
  from: FillRgba,
  to: FillRgba,
  t: number,
  out: Float64Array = new Float64Array(5),
): Float64Array {
  const a0 = from[3] / 255;
  const a1 = to[3] / 255;
  const a = a0 + (a1 - a0) * t;
  for (let c = 0; c < 3; c++) {
    const c0 = from[c]! / 255;
    const c1 = to[c]! / 255;
    out[c] = a > 0 ? clamp01((c0 * a0 + (c1 * a1 - c0 * a0) * t) / a) : c0 + (c1 - c0) * t;
  }
  out[3] = a;
  out[4] = 0.299 * out[0]! + 0.587 * out[1]! + 0.114 * out[2]!;
  return out;
}

/** The block with `fill` composited through `coverage` (block-sized, null = everywhere). */
export function gradientBlockReference(
  block: FillBlock,
  coverage: Uint8Array | null,
  fill: GradientFill,
): Uint8Array | Uint8ClampedArray {
  const { gradient } = fill;
  const ox = fill.origin?.x ?? 0;
  const oy = fill.origin?.y ?? 0;
  return compositeBlock(block, coverage, fill.opacity, fill.blendMode, (x, y, out) => {
    const t = gradientT(gradient, ox + x + 0.5, oy + y + 0.5);
    gradientColorAt(gradient.from, gradient.to, t, out);
  });
}

/**
 * The end point constrained to the nearest 45° direction from `start` (Shift): the projection
 * of the drag vector onto that direction, so horizontal, vertical and diagonal drags stay on
 * exact coordinates.
 */
export function constrainGradientEnd(start: GradientPoint, end: GradientPoint): GradientPoint {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return { x: end.x, y: end.y };
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  const ux = Math.round(Math.cos(angle) * 1e9) / 1e9;
  const uy = Math.round(Math.sin(angle) * 1e9) / 1e9;
  if (ux === 0 || uy === 0) {
    return ux === 0 ? { x: start.x, y: end.y } : { x: end.x, y: start.y };
  }
  // Diagonal: equal |dx| and |dy| along the signs of the direction.
  const s = (dx * Math.sign(ux) + dy * Math.sign(uy)) / 2;
  return { x: start.x + s * Math.sign(ux), y: start.y + s * Math.sign(uy) };
}
