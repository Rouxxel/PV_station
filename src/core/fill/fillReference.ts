// CPU reference for Edit > Fill and Edit > Stroke (PRD §2.6): the oracle for the GPU fill pass
// (`src/render/shaders/fill.glsl.ts`) and the fallback when no GPU is available.
//
// A fill composites a source colour onto a target block through a coverage mask, with the layer
// compositing maths of ARCHITECTURE §3 evaluated per pixel:
//   as   = opacity · sourceAlpha · coverage / 255
//   co_p = cs·as·(1 − ab) + cb_p·(1 − as) + as·ab·B(cb, cs)
//   ao   = as + ab·(1 − as)
// on straight RGBA8 storage (premultiplied only inside the formula). The result is rounded half
// up; colour under a rounded alpha byte of 0 is stored as 0 (the readback rule of `textures.ts`).
// Mask targets are opaque grey: the source is the colour's luminance and the result is
// v + as·(B(v, grey) − v), i.e. the same formula with ab = 1.
//
// Pixels with coverage 0 keep their exact bytes.
//
// Stroke regions come from `morphology.ts` on the selection's coverage:
//   Inside  = selection · (1 − contract(w))
//   Outside = expand(w) · (1 − selection)
//   Centre  = border(w) = expand(⌈w/2⌉) · (1 − contract(⌊w/2⌋))
// Morphology caps a single expand/contract at MAX_MODIFY_RADIUS (100 px) and a border at
// MAX_BORDER_WIDTH (200 px); wider strokes (up to 250 px) chain steps, whose discs add up.

import { BLEND_FUNCTIONS } from '../blend/blendModes';
import type { BlendMode, Rect } from '../document/types';
import {
  border,
  contract,
  expand,
  MAX_BORDER_WIDTH,
  MAX_MODIFY_RADIUS,
} from '../selection/morphology';

export type FillRgb = readonly [number, number, number];

/** A solid fill: straight colour (0–255), opacity 0–1 and a separable blend mode. */
export interface SolidFill {
  color: FillRgb;
  opacity: number;
  blendMode: BlendMode;
}

/** A block of target pixels: straight RGBA8 (4 channels) or 8-bit mask values (1 channel). */
export interface FillBlock {
  pixels: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: 1 | 4;
}

export type StrokeLocation = 'inside' | 'center' | 'outside';

export const MIN_STROKE_WIDTH = 1;
export const MAX_STROKE_WIDTH = 250;

/** Grey a colour paints on a mask: rounded Rec. 601 luminance (as the Brush on masks). */
export function fillGrey(color: FillRgb): number {
  return Math.round(0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]);
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function checkBlock(block: FillBlock, coverage: Uint8Array | null): void {
  const { pixels, width, height, channels } = block;
  if (pixels.length !== width * height * channels) {
    throw new RangeError(
      `fill block has ${pixels.length} values, expected ${width * height * channels}`,
    );
  }
  if (coverage && coverage.length !== width * height) {
    throw new RangeError(`coverage has ${coverage.length} values, expected ${width * height}`);
  }
}

/**
 * Straight colour (0–1) and alpha (0–1) of a fill source at a block pixel, plus the grey (0–1)
 * it paints on masks. `x`, `y` are block pixel indices; the source writes into `out`.
 */
export type FillSourceSampler = (x: number, y: number, out: FillSourceSample) => void;

/** `[r, g, b, a, grey]`, all 0–1 (see `FillSourceSampler`). */
export type FillSourceSample = Float64Array;

/**
 * The block with a per-pixel source composited through `coverage` (block-sized bytes, null =
 * everywhere) at `opacity` (0–1) with `blendMode`; a new array of the block's type. Pixels whose
 * effective alpha (opacity · source alpha · coverage) is 0 keep their exact bytes. Shared by
 * solid fills and gradients (`gradient.ts`); the GPU fill pass mirrors it.
 */
export function compositeBlock(
  block: FillBlock,
  coverage: Uint8Array | null,
  opacity: number,
  blendMode: BlendMode,
  source: FillSourceSampler,
): Uint8Array | Uint8ClampedArray {
  checkBlock(block, coverage);
  const { pixels, width, height, channels } = block;
  const out = pixels.slice();
  const op = clamp01(opacity);
  if (op === 0) return out;
  const blend = BLEND_FUNCTIONS[blendMode];
  const sample: FillSourceSample = new Float64Array(5);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const cov = coverage ? coverage[i]! : 255;
      if (cov === 0) continue;
      source(x, y, sample);
      const as = (op * sample[3]! * cov) / 255;
      if (as <= 0) continue;
      if (channels === 1) {
        const v = pixels[i]! / 255;
        const grey = sample[4]!;
        out[i] = Math.round(255 * clamp01(v + as * (blend(v, grey) - v)));
        continue;
      }
      const o = i * 4;
      const ab = pixels[o + 3]! / 255;
      const ao = as + ab * (1 - as);
      const alpha = Math.round(ao * 255);
      out[o + 3] = alpha;
      for (let c = 0; c < 3; c++) {
        if (alpha === 0) {
          out[o + c] = 0;
          continue;
        }
        const cb = pixels[o + c]! / 255;
        const s = sample[c]!;
        const co = s * as * (1 - ab) + cb * ab * (1 - as) + as * ab * blend(cb, s);
        out[o + c] = Math.round(255 * clamp01(co / ao));
      }
    }
  }
  return out;
}

/**
 * The block with `fill` composited through `coverage` (block-sized bytes, null = everywhere);
 * a new array of the block's type.
 */
export function fillBlockReference(
  block: FillBlock,
  coverage: Uint8Array | null,
  fill: SolidFill,
): Uint8Array | Uint8ClampedArray {
  const [r, g, b] = fill.color;
  const grey = fillGrey(fill.color) / 255;
  const cs = [r / 255, g / 255, b / 255];
  return compositeBlock(block, coverage, fill.opacity, fill.blendMode, (_x, _y, out) => {
    out[0] = cs[0]!;
    out[1] = cs[1]!;
    out[2] = cs[2]!;
    out[3] = 1;
    out[4] = grey;
  });
}

/** Bounds of the non-zero coverage (`width × height` bytes), or null when nothing is covered. */
export function coverageBounds(coverage: Uint8Array, width: number, height: number): Rect | null {
  let minX = width;
  let maxX = -1;
  let minY = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let first = -1;
    let last = -1;
    for (let x = 0; x < width; x++) {
      if (coverage[row + x] !== 0) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first < 0) continue;
    if (minY < 0) minY = y;
    maxY = y;
    if (first < minX) minX = first;
    if (last > maxX) maxX = last;
  }
  if (minY < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** The `rect` part of a `width`-wide buffer with `channels` values per pixel, as a new array. */
export function extractBlock<T extends Uint8Array | Uint8ClampedArray>(
  buffer: T,
  width: number,
  channels: number,
  rect: Rect,
): T {
  const row = rect.width * channels;
  const out = new (buffer.constructor as new (length: number) => T)(row * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const from = ((rect.y + y) * width + rect.x) * channels;
    out.set(buffer.subarray(from, from + row), y * row);
  }
  return out;
}

/** A copy of `buffer` with the `rect`-sized `block` pasted at `rect`. */
export function pasteBlock<T extends Uint8Array | Uint8ClampedArray>(
  buffer: T,
  width: number,
  channels: number,
  rect: Rect,
  block: Uint8Array | Uint8ClampedArray,
): T {
  const out = buffer.slice() as T;
  const row = rect.width * channels;
  for (let y = 0; y < rect.height; y++) {
    out.set(block.subarray(y * row, (y + 1) * row), ((rect.y + y) * width + rect.x) * channels);
  }
  return out;
}

/** `a · (1 − b)` per pixel with exact rounding of a·(255 − b)/255. */
function minus(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    const e = a[i]!;
    if (e === 0) continue;
    const t = e * (255 - b[i]!) + 128;
    out[i] = (t + (t >> 8)) >> 8;
  }
  return out;
}

/** Morphology step by any radius: chains steps of at most MAX_MODIFY_RADIUS. */
function chain(
  step: typeof expand,
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  let left = Math.max(0, Math.round(radius));
  let out = step(mask, width, height, Math.min(left, MAX_MODIFY_RADIUS));
  left -= MAX_MODIFY_RADIUS;
  while (left > 0) {
    out = step(out, width, height, Math.min(left, MAX_MODIFY_RADIUS));
    left -= MAX_MODIFY_RADIUS;
  }
  return out;
}

/** Clamps a stroke width to 1–250 whole px. */
export function clampStrokeWidth(width: number): number {
  if (!Number.isFinite(width)) return MIN_STROKE_WIDTH;
  return Math.min(MAX_STROKE_WIDTH, Math.max(MIN_STROKE_WIDTH, Math.round(width)));
}

/**
 * Coverage of a `strokeWidth`-px stroke (1–250, rounded) of the selection `mask`
 * (`width × height` bytes) at `location`; a new document-sized array.
 */
export function strokeCoverage(
  mask: Uint8Array,
  width: number,
  height: number,
  strokeWidth: number,
  location: StrokeLocation,
): Uint8Array {
  const w = clampStrokeWidth(strokeWidth);
  if (location === 'inside') return minus(mask, chain(contract, mask, width, height, w));
  if (location === 'outside') return minus(chain(expand, mask, width, height, w), mask);
  if (w <= MAX_BORDER_WIDTH) return border(mask, width, height, w);
  return minus(
    chain(expand, mask, width, height, Math.ceil(w / 2)),
    chain(contract, mask, width, height, Math.floor(w / 2)),
  );
}
