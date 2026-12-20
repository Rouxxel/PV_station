// CPU reference compositor: exact Float64 maths for the layer-onto-backdrop
// formula of the architecture's "Compositing maths" section. It is the oracle
// the GPU compositor and merge/flatten are tested against, so clarity wins
// over speed.
//
// Phase 1 scope: flat stacks of pixel and adjustment layers. Groups and clipping
// throw `NotYetSupportedError` until their dedicated issues extend this file.

import { applyExposure, applyHsl, applyLevels, type Rgb } from '../adjustments/reference';
import { buildCurveLut } from '../adjustments/curves';
import { BLEND_FUNCTIONS } from '../blend/blendModes';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  BufferId,
  Document,
  Layer,
  PixelLayer,
  Rect,
} from '../document/types';

export type PixelBuffers = ReadonlyMap<BufferId, Uint8ClampedArray | Uint8Array>;

export type NotYetSupportedCode = 'GROUP' | 'CLIPPING';

export class NotYetSupportedError extends Error {
  readonly code: NotYetSupportedCode;
  readonly layerId: string;

  constructor(code: NotYetSupportedCode, layerId: string) {
    super(`Compositing ${code.toLowerCase()} layers is not supported yet (layer ${layerId})`);
    this.name = 'NotYetSupportedError';
    this.code = code;
    this.layerId = layerId;
  }
}

export interface CompositeOptions {
  /** Document-space region to composite (integer, inside the canvas). Default: the whole canvas. */
  rect?: Rect;
}

/** Canvas the layers live on: document size, which also sizes the layer masks. */
export interface CompositeCanvas {
  width: number;
  height: number;
}

export interface CompositeResult {
  width: number;
  height: number;
  /** Row-major premultiplied RGBA in [0,1], `width * height * 4` values. */
  premultiplied: Float64Array;
  /** Straight RGBA8: `alpha = round(a * 255)`, `c = alpha > 0 ? round(c_p / a * 255) : 0`. */
  toStraightRgba8(): Uint8ClampedArray;
}

/** Composite every visible layer of `doc` onto a transparent backdrop. */
export function compositeDocument(
  doc: Document,
  buffers: PixelBuffers,
  options: CompositeOptions = {},
): CompositeResult {
  return compositeLayers(doc.layers, buffers, { width: doc.width, height: doc.height }, options);
}

/**
 * Composite an arbitrary flat layer list (index 0 = bottom) onto a transparent
 * backdrop of `canvas` size.
 */
export function compositeLayers(
  layers: readonly Layer[],
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
  options: CompositeOptions = {},
): CompositeResult {
  assertCanvas(canvas);
  const rect = options.rect ?? { x: 0, y: 0, width: canvas.width, height: canvas.height };
  assertRect(rect, canvas);

  const out = new Float64Array(rect.width * rect.height * 4);
  for (const layer of layers) {
    // Hidden layers are skipped (a hidden clipping base hides its whole group).
    if (!layer.visible) continue;
    if (layer.kind === 'group') throw new NotYetSupportedError('GROUP', layer.id);
    if (layer.clipped) throw new NotYetSupportedError('CLIPPING', layer.id);
    if (layer.kind === 'adjustment') {
      compositeAdjustmentLayer(out, rect, layer, buffers, canvas);
      continue;
    }
    compositePixelLayer(out, rect, layer, buffers, canvas);
  }
  return makeResult(rect.width, rect.height, out);
}

function compositePixelLayer(
  out: Float64Array,
  rect: Rect,
  layer: PixelLayer,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  if (!Number.isInteger(layer.offsetX) || !Number.isInteger(layer.offsetY)) {
    throw new RangeError(`Layer ${layer.id} has a fractional offset; only integers are supported`);
  }
  const pixels = requireBuffer(buffers, layer.buffer, layer.width * layer.height * 4, layer.id);
  const mask =
    layer.mask && layer.mask.enabled
      ? requireBuffer(buffers, layer.mask.buffer, canvas.width * canvas.height, layer.id)
      : null;
  const blend = BLEND_FUNCTIONS[layer.blendMode];
  const opacity = layer.opacity;
  if (opacity <= 0) return;

  // Intersection of the layer bounds with the composited rect (document space).
  const x0 = Math.max(rect.x, layer.offsetX);
  const y0 = Math.max(rect.y, layer.offsetY);
  const x1 = Math.min(rect.x + rect.width, layer.offsetX + layer.width);
  const y1 = Math.min(rect.y + rect.height, layer.offsetY + layer.height);

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const src = ((y - layer.offsetY) * layer.width + (x - layer.offsetX)) * 4;
      const maskValue = mask ? mask[y * canvas.width + x]! / 255 : 1;
      const as = (pixels[src + 3]! / 255) * opacity * maskValue;
      if (as === 0) continue;

      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      const ab = out[dst + 3]!;
      for (let c = 0; c < 3; c++) {
        const cs = pixels[src + c]! / 255;
        const cbP = out[dst + c]!;
        const cb = ab > 0 ? cbP / ab : 0;
        out[dst + c] = cs * as * (1 - ab) + cbP * (1 - as) + as * ab * blend(cb, cs);
      }
      out[dst + 3] = as + ab * (1 - as);
    }
  }
}

type AdjustmentKernel = (r: number, g: number, b: number) => Rgb;

/**
 * Per-pixel adjustment function in straight 0..255 space. Curves is hoisted through the same
 * byte LUTs the GPU uploads; unlike `adjustBlock`, nothing is byte-rounded before or after the
 * adjustment because compositing stays in float until `toStraightRgba8`.
 */
function adjustmentKernel(adjustment: AdjustmentParams): AdjustmentKernel {
  switch (adjustment.type) {
    case 'hsl': {
      const params = adjustment.params;
      return (r, g, b) => applyHsl(r, g, b, params);
    }
    case 'curves': {
      const luts = {
        rgb: buildCurveLut(adjustment.params.rgb),
        r: buildCurveLut(adjustment.params.r),
        g: buildCurveLut(adjustment.params.g),
        b: buildCurveLut(adjustment.params.b),
      };
      const lookup = (lut: Uint8Array, value: number): number =>
        lut[Math.min(255, Math.max(0, Math.round(value)))]!;
      return (r, g, b) => [
        lookup(luts.r, lookup(luts.rgb, r)),
        lookup(luts.g, lookup(luts.rgb, g)),
        lookup(luts.b, lookup(luts.rgb, b)),
      ];
    }
    case 'levels': {
      const params = adjustment.params;
      return (r, g, b) => applyLevels(r, g, b, params);
    }
    case 'exposure': {
      const params = adjustment.params;
      return (r, g, b) => applyExposure(r, g, b, params);
    }
  }
}

/**
 * Architecture §3 adjustment step: `ca = f(cb)` on the un-premultiplied backdrop, then
 * `co_p = lerp(cb_p, ab · B(cb, ca), opacity · mask)` with alpha unchanged. In particular a
 * non-normal blend mode blends the adjusted image against the unadjusted backdrop instead of
 * compositing it like a pixel layer (the Photoshop reading of an adjustment layer's mode).
 */
function compositeAdjustmentLayer(
  out: Float64Array,
  rect: Rect,
  layer: AdjustmentLayer,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  const mask =
    layer.mask && layer.mask.enabled
      ? requireBuffer(buffers, layer.mask.buffer, canvas.width * canvas.height, layer.id)
      : null;
  const opacity = layer.opacity;
  if (opacity <= 0) return;
  const adjust = adjustmentKernel(layer.adjustment);
  const blend = BLEND_FUNCTIONS[layer.blendMode];

  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const maskValue = mask ? mask[y * canvas.width + x]! / 255 : 1;
      const k = opacity * maskValue;
      if (k === 0) continue;
      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      const ab = out[dst + 3]!;
      if (ab <= 0) continue;

      const cb: Rgb = [out[dst]! / ab, out[dst + 1]! / ab, out[dst + 2]! / ab];
      const adjusted = adjust(cb[0] * 255, cb[1] * 255, cb[2] * 255);
      for (let c = 0; c < 3; c++) {
        const ca = adjusted[c]! / 255;
        const adjustedPremultiplied = ab * blend(cb[c]!, ca);
        out[dst + c] = out[dst + c]! * (1 - k) + adjustedPremultiplied * k;
      }
      // Alpha is unchanged by adjustment layers.
    }
  }
}

function makeResult(width: number, height: number, premultiplied: Float64Array): CompositeResult {
  return {
    width,
    height,
    premultiplied,
    toStraightRgba8: () => toStraightRgba8(premultiplied),
  };
}

/** Premultiplied floats → straight RGBA8, rounding to nearest (half up). */
export function toStraightRgba8(premultiplied: Float64Array): Uint8ClampedArray {
  const result = new Uint8ClampedArray(premultiplied.length);
  for (let i = 0; i < premultiplied.length; i += 4) {
    const a = premultiplied[i + 3]!;
    // Math.round explicitly: Uint8ClampedArray assignment rounds half to even.
    const alpha = Math.round(a * 255);
    // Colour under a stored alpha of 0 is never kept, even when `a` is just above 0.
    for (let c = 0; c < 3; c++) {
      result[i + c] = alpha > 0 ? Math.round((premultiplied[i + c]! / a) * 255) : 0;
    }
    result[i + 3] = alpha;
  }
  return result;
}

function requireBuffer(
  buffers: PixelBuffers,
  id: BufferId,
  expectedLength: number,
  layerId: string,
): Uint8ClampedArray | Uint8Array {
  const buffer = buffers.get(id);
  if (!buffer) throw new Error(`Buffer ${id} of layer ${layerId} is missing`);
  if (buffer.length !== expectedLength) {
    throw new RangeError(
      `Buffer ${id} of layer ${layerId} has ${buffer.length} bytes, expected ${expectedLength}`,
    );
  }
  return buffer;
}

function assertCanvas(canvas: CompositeCanvas): void {
  if (
    !Number.isInteger(canvas.width) ||
    !Number.isInteger(canvas.height) ||
    canvas.width < 1 ||
    canvas.height < 1
  ) {
    throw new RangeError(`Invalid canvas size ${canvas.width}×${canvas.height}`);
  }
}

function assertRect(rect: Rect, canvas: CompositeCanvas): void {
  const valid =
    [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) &&
    rect.width >= 0 &&
    rect.height >= 0 &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= canvas.width &&
    rect.y + rect.height <= canvas.height;
  if (!valid) {
    throw new RangeError(
      `Rect ${rect.x},${rect.y} ${rect.width}×${rect.height} must be integer and inside the canvas`,
    );
  }
}
