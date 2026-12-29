// Brush stroke model: input points -> evenly spaced dabs, plus the CPU references the GPU brush
// engine (src/render/brushEngine.ts) is tested against.
//
// Opacity/flow model (Photoshop-like). Within one stroke every dab adds `flowAlpha · coverage`
// to a stroke mask with
//   mask = 1 − Π(1 − flowAlpha · coverage)
// and the stroke reaches the layer only once, as `opacity · mask`. Overlapping dabs therefore
// build up towards `opacity` but never past it.
//   paint, colour target (straight RGBA8):  source-over of `color` with alpha `opacity · mask`
//   erase, colour target:                   a' = a · (1 − opacity · mask), colour kept
//   paint, mask target (8-bit grey):        v' = v + (grey − v) · opacity · mask
//   erase, mask target:                     v' = v · (1 − opacity · mask) (erases to black)
// With a selection clip (`clip`, target-sized coverage bytes) `opacity · mask` is further
// multiplied by `clip / 255`: unselected pixels never change, partial coverage scales the effect.
//
// Pixel convention (architecture §3): pixel (x, y) covers [x, x+1) × [y, y+1) and is sampled at
// its centre (x + 0.5, y + 0.5); dab centres are document coordinates and may be fractional.

import type { Rect } from '../document/types';

export type BrushMode = 'paint' | 'erase';

/** Round keeps the separately adjustable hardness. The other tips use preset hardness. */
export type BrushShape = 'round' | 'soft-round' | 'hard-round' | 'square';

/** Straight sRGB colour, 0..255 per channel. */
export type Rgb8 = readonly [number, number, number];

export interface BrushParams {
  /** Diameter in document px (1..2500). */
  size: number;
  /** 0 = soft (falloff from the centre), 1 = hard (1 px anti-aliased edge). */
  hardness: number;
  /** Dab shape preset, defaulting to the adjustable round tip. */
  shape?: BrushShape;
  /** Cap of the whole stroke, 0..1. */
  opacity: number;
  /** Per-dab build-up, 0..1. */
  flow: number;
  /** Dab distance as a fraction of the current diameter. */
  spacing: number;
  /** Pressure scales the diameter (never below 1 px). */
  pressureSize: boolean;
  /** Pressure scales each dab's flow. */
  pressureOpacity: boolean;
  mode: BrushMode;
  color: Rgb8;
  /** Grey painted on mask targets (0..255); defaults to the luminance of `color`. */
  grey?: number;
  /**
   * Selection clip in target pixels (`width × height` coverage bytes, 255 = fully selected), or
   * null/absent for no selection. The stroke's effect is multiplied by `clip / 255`.
   */
  clip?: Uint8Array | null;
}

/** The brush parameters a stroke on a target needs (GPU session and CPU reference alike). */
export type StrokeApplyParams = Pick<
  BrushParams,
  'hardness' | 'shape' | 'opacity' | 'mode' | 'color' | 'grey' | 'clip'
>;

/** One pointer sample; `pressure` is 0..1 (mouse input counts as 1). */
export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

export interface Dab {
  /** Centre in document px. */
  x: number;
  y: number;
  /** Diameter in document px. */
  size: number;
  /** Flow of this dab after pressure, 0..1. */
  flowAlpha: number;
}

export const DEFAULT_SPACING = 0.1;
export const MIN_DAB_SIZE = 1;
/**
 * Smallest radius a dab is drawn with: a 1 px dab between pixel centres would otherwise cover
 * no centre at all. A 1 px dab centred on a pixel still covers exactly that pixel.
 */
export const MIN_DAB_RADIUS = 1;
/** Lower bound on the dab distance so 1 px brushes do not emit thousands of dabs per stroke. */
export const MIN_SPACING_PX = 0.5;

export function defaultBrushParams(): BrushParams {
  return {
    size: 30,
    hardness: 1,
    opacity: 1,
    flow: 1,
    spacing: DEFAULT_SPACING,
    pressureSize: false,
    pressureOpacity: false,
    mode: 'paint',
    color: [0, 0, 0],
  };
}

/** Rec. 601 luma of a colour, rounded: the grey a brush paints on a mask. */
export function luminance(color: Rgb8): number {
  return Math.round(0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]);
}

export function maskGrey(params: Pick<BrushParams, 'color' | 'grey'>): number {
  return params.grey ?? luminance(params.color);
}

type SpacingParams = Pick<
  BrushParams,
  'size' | 'flow' | 'spacing' | 'pressureSize' | 'pressureOpacity'
>;

/**
 * Turns the pointer samples of one stroke into dabs. Dabs sit at a fixed distance along the
 * polyline (spacing × the diameter of the previous dab); the distance left over at the end of a
 * segment carries into the next one, so dab positions do not depend on how many events describe
 * the same path.
 */
export class StrokeState {
  private readonly params: SpacingParams;
  private last: StrokePoint | null = null;
  /** Path distance from the end of the last segment to the next dab. */
  private toNext = 0;

  constructor(params: SpacingParams) {
    this.params = { ...params };
  }

  /** Adds a sample and returns the dabs it produced (the first sample always produces one). */
  addPoint(point: StrokePoint): Dab[] {
    const previous = this.last;
    this.last = { ...point };
    if (!previous) {
      const dab = this.dabAt(point.x, point.y, point.pressure);
      this.toNext = this.spacingPx(dab.size);
      return [dab];
    }

    const dx = point.x - previous.x;
    const dy = point.y - previous.y;
    const length = Math.hypot(dx, dy);
    if (length === 0) {
      return [];
    }
    const dabs: Dab[] = [];
    let travelled = 0;
    while (this.toNext <= length - travelled) {
      travelled += this.toNext;
      const t = travelled / length;
      const pressure = previous.pressure + (point.pressure - previous.pressure) * t;
      const dab = this.dabAt(previous.x + dx * t, previous.y + dy * t, pressure);
      dabs.push(dab);
      this.toNext = this.spacingPx(dab.size);
    }
    this.toNext -= length - travelled;
    return dabs;
  }

  private dabAt(x: number, y: number, pressure: number): Dab {
    const { size, flow, pressureSize, pressureOpacity } = this.params;
    const p = clamp01(pressure);
    return {
      x,
      y,
      size: Math.max(MIN_DAB_SIZE, pressureSize ? size * p : size),
      flowAlpha: clamp01(pressureOpacity ? flow * p : flow),
    };
  }

  private spacingPx(diameter: number): number {
    return Math.max(MIN_SPACING_PX, this.params.spacing * diameter);
  }
}

/** All dabs of a stroke described by `points`. */
export function strokeDabs(points: readonly StrokePoint[], params: SpacingParams): Dab[] {
  const state = new StrokeState(params);
  return points.flatMap((point) => state.addPoint(point));
}

/** Radius a dab of diameter `size` is drawn with (never below MIN_DAB_RADIUS). */
export function dabRadius(size: number): number {
  return Math.max(MIN_DAB_RADIUS, size / 2);
}

/** Hardness used to render the given preset. */
export function brushHardness(hardness: number, shape: BrushShape = 'round'): number {
  if (shape === 'round') return hardness;
  return shape === 'soft-round' ? 0.5 : 1;
}

/** Radius inside which a dab covers fully: `hardness · r`, keeping at least 1 px of falloff. */
export function innerRadius(radius: number, hardness: number): number {
  return Math.max(0, Math.min(clamp01(hardness) * radius, radius - 1));
}

/**
 * Coverage (0..1) of pixel (px, py) by a dab, sampled at the pixel centre: 1 inside
 * `innerRadius`, smoothstep down to 0 at `dabRadius`. The GPU shader uses the same formula.
 */
export function dabCoverage(
  dab: Dab,
  hardness: number,
  px: number,
  py: number,
  shape: BrushShape = 'round',
): number {
  const radius = dabRadius(dab.size);
  const inner = innerRadius(radius, brushHardness(hardness, shape));
  const dx = px + 0.5 - dab.x;
  const dy = py + 0.5 - dab.y;
  const distance = shape === 'square' ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy);
  return 1 - smoothstep(inner, radius, distance);
}

/** GLSL `smoothstep` (edge0 < edge1). */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Integer pixel rect containing every pixel a dab can touch. */
export function dabRect(dab: Dab): Rect {
  const radius = dabRadius(dab.size);
  const x0 = Math.floor(dab.x - radius);
  const y0 = Math.floor(dab.y - radius);
  const x1 = Math.ceil(dab.x + radius);
  const y1 = Math.ceil(dab.y + radius);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Union of the dab rects, or null without dabs. Not clipped to any canvas. */
export function dirtyRect(dabs: readonly Dab[]): Rect | null {
  let union: Rect | null = null;
  for (const dab of dabs) {
    union = unionRect(union, dabRect(dab));
  }
  return union;
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x, y, width: right - x, height: bottom - y };
}

/** `rect` clipped to a `width × height` canvas, or null when nothing is left. */
export function clipRect(rect: Rect | null, width: number, height: number): Rect | null {
  if (!rect) return null;
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

/** Pixels a stroke is applied to: straight RGBA8 (4 channels) or an 8-bit grey mask (1). */
export interface StrokeBuffer {
  width: number;
  height: number;
  channels: 1 | 4;
  data: Uint8ClampedArray | Uint8Array;
}

/** Stroke mask (0..1 per pixel, Float64) accumulated from `dabs`. */
export function referenceStrokeMask(
  width: number,
  height: number,
  dabs: readonly Dab[],
  hardness: number,
  shape: BrushShape = 'round',
): Float64Array {
  // Holds Π(1 − flowAlpha · coverage) until the final inversion.
  const remaining = new Float64Array(width * height).fill(1);
  for (const dab of dabs) {
    const rect = clipRect(dabRect(dab), width, height);
    if (!rect) continue;
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      for (let x = rect.x; x < rect.x + rect.width; x++) {
        const i = y * width + x;
        remaining[i] =
          (remaining[i] ?? 1) * (1 - dab.flowAlpha * dabCoverage(dab, hardness, x, y, shape));
      }
    }
  }
  return remaining.map((value) => 1 - value);
}

/**
 * CPU reference stroke compositor. Returns a new array (the input is never mutated). Colour under
 * a resulting alpha of 0 is cleared, as the premultiplied GPU textures cannot keep it.
 */
export function referenceStroke(
  buffer: StrokeBuffer,
  dabs: readonly Dab[],
  params: StrokeApplyParams,
): Uint8ClampedArray {
  const { width, height, channels, data } = buffer;
  if (data.length !== width * height * channels) {
    throw new RangeError(`Expected ${width * height * channels} values, got ${data.length}.`);
  }
  const mask = referenceStrokeMask(width, height, dabs, params.hardness, params.shape);
  const clip = params.clip ?? null;
  if (clip && clip.length !== width * height) {
    throw new RangeError(`Expected a ${width * height}-value clip, got ${clip.length}.`);
  }
  const out = new Uint8ClampedArray(data);
  const opacity = clamp01(params.opacity);
  const erase = params.mode === 'erase';
  const grey = maskGrey(params) / 255;
  const [r, g, b] = params.color.map((c) => c / 255) as [number, number, number];

  for (let i = 0; i < width * height; i++) {
    const as = opacity * (mask[i] ?? 0) * (clip ? (clip[i] ?? 0) / 255 : 1);
    if (as === 0) continue;
    if (channels === 1) {
      const v = (data[i] ?? 0) / 255;
      out[i] = Math.round(255 * (erase ? v * (1 - as) : v + (grey - v) * as));
      continue;
    }
    const o = i * 4;
    const ab = (data[o + 3] ?? 0) / 255;
    if (erase) {
      const alpha = Math.round(255 * ab * (1 - as));
      out[o + 3] = alpha;
      if (alpha === 0) out.fill(0, o, o + 3);
      continue;
    }
    const ao = as + ab * (1 - as);
    const alpha = Math.round(255 * ao);
    out[o + 3] = alpha;
    if (alpha === 0) {
      out.fill(0, o, o + 3);
      continue;
    }
    const keep = ab * (1 - as);
    out[o] = Math.round((255 * (r * as + ((data[o] ?? 0) / 255) * keep)) / ao);
    out[o + 1] = Math.round((255 * (g * as + ((data[o + 1] ?? 0) / 255) * keep)) / ao);
    out[o + 2] = Math.round((255 * (b * as + ((data[o + 2] ?? 0) / 255) * keep)) / ao);
  }
  return out;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
