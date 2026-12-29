// CPU reference compositor: exact Float64 maths for the compositing model in
// `documentation/architecture/ARCHITECTURE.md` §3. It is the oracle the GPU
// compositor and merge/flatten are tested against, so clarity wins over speed.
//
// Architecture reading implemented here:
// - Pixel layers use `co_p = cs·as·(1 − ab) + cb_p·(1 − as) + as·ab·B(cb, cs)`
//   and `ao = as + ab·(1 − as)`, with `as` scaled by opacity and mask.
// - Adjustment layers evaluate `ca = f(cb)` on the straight backdrop colour and
//   interpolate towards `ab·B(cb, ca)` by opacity·mask; alpha is unchanged.
// - An isolated group (every group blend mode except Pass Through) composites
//   its children onto a transparent buffer, then participates as one layer.
//   Adjustments inside it therefore see only the group's own children.
// - A Pass Through group keeps `before`, composites its children directly onto
//   the backdrop (`after`), then uses `lerp(before, after, opacity·mask)` on
//   the premultiplied channels. At opacity 1 with no enabled mask this is the
//   identical operation sequence as the same stack ungrouped. In particular,
//   adjustments inside Pass Through groups can see content below the group.
// - A clipping chain is a base plus its consecutive clipped siblings. The base
//   is first composited onto transparent with Normal blend, opacity 1 and its
//   own mask. Clipped pixel layers then use the alpha-preserving source-atop
//   formula `co_p = cb_p·(1 − as) + as·ab·B(cb, cs)`, `ao = ab`; clipped
//   adjustments use the ordinary alpha-preserving adjustment rule inside that
//   buffer. The chain participates through the base's blend mode and opacity.
//   A hidden base hides the whole chain.
//
// Readings where the architecture is silent or has a necessary consequence:
// - `locked` is an editing constraint only and has no compositing effect.
// - Groups may be clipping bases but cannot themselves be clipped. Compositing
//   any group base onto transparent necessarily isolates its content for the
//   clipping chain. Since Pass Through has no blend function of its own, a
//   Pass Through group used as a clipping base participates in the final step
//   with Normal; this is the Photoshop-style reading of a clipping base whose
//   own mode is purely organisational.
// - The document model does not forbid an adjustment layer as a clipping base,
//   but such a base contributes no alpha footprint to the transparent clipping
//   buffer. The literal consequence of the architecture's step 1 is that the
//   whole chain is transparent.
// - Hidden clipped members are skipped without breaking the chain. A visible
//   clipped layer encountered without a preceding unclipped sibling is invalid
//   input (see `validateInvariants`) and raises `RangeError` rather than being
//   composited as if it were unclipped.

import { applyExposure, applyHsl, applyLevels, type Rgb } from '../adjustments/reference';
import { buildCurveLut } from '../adjustments/curves';
import { prepareExtendedAdjustment, type MutableRgb } from '../adjustments/extended';
import { BLEND_FUNCTIONS } from '../blend/blendModes';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  BlendMode,
  BufferId,
  Document,
  GroupLayer,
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
 * Composite an arbitrary layer list (index 0 = bottom) onto a transparent
 * backdrop of `canvas` size. Group children are composited recursively.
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
  compositeStack(layers, out, rect, buffers, canvas);
  return makeResult(rect.width, rect.height, out);
}

/**
 * Composite a sibling list onto `out`, bottom to top. Clipped layers are consumed
 * together with their nearest unclipped sibling below; a clipped layer encountered
 * here therefore has no valid base.
 */
function compositeStack(
  layers: readonly Layer[],
  out: Float64Array,
  rect: Rect,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  let index = 0;
  while (index < layers.length) {
    const layer = layers[index]!;
    if (layer.clipped) {
      // Hidden layers are skipped even in malformed input. A visible one has no
      // defined clipping surface without an unclipped sibling below it.
      if (!layer.visible) {
        index++;
        continue;
      }
      throw new RangeError(`Clipped layer ${layer.id} has no unclipped sibling below it`);
    }

    const clipped: Layer[] = [];
    let next = index + 1;
    while (next < layers.length && layers[next]!.clipped) {
      clipped.push(layers[next]!);
      next++;
    }

    if (clipped.length > 0) {
      // A hidden base hides its whole clipping chain. Visibility of the chain
      // members themselves is handled while compositing the chain.
      if (layer.visible) compositeClippingChain(out, rect, layer, clipped, buffers, canvas);
    } else if (layer.visible) {
      compositeLayer(out, rect, layer, buffers, canvas);
    }
    index = next;
  }
}

function compositeLayer(
  out: Float64Array,
  rect: Rect,
  layer: Layer,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  if (layer.kind === 'group') {
    compositeGroupLayer(out, rect, layer, buffers, canvas);
  } else if (layer.kind === 'adjustment') {
    compositeAdjustmentLayer(out, rect, layer, buffers, canvas);
  } else {
    compositePixelLayer(out, rect, layer, buffers, canvas);
  }
}

function compositeGroupLayer(
  out: Float64Array,
  rect: Rect,
  group: GroupLayer,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  const mask = requireMask(group, buffers, canvas);
  if (group.blendMode === 'pass-through') {
    // Architecture §3: keep `before`, composite the children directly onto the
    // backdrop (`after`), then interpolate all premultiplied channels. Even at
    // zero opacity the children are composited first so missing/invalid buffers
    // are diagnosed exactly as they are for flat zero-opacity layers.
    const before = new Float64Array(out);
    compositeStack(group.children, out, rect, buffers, canvas);
    applyPassThroughParticipation(before, out, rect, group.opacity, mask, canvas);
    return;
  }

  const isolated = new Float64Array(out.length);
  compositeStack(group.children, isolated, rect, buffers, canvas);
  compositePremultipliedSource(out, isolated, rect, group.blendMode, group.opacity, mask, canvas);
}

/** Apply the Pass Through group participation `lerp(before, after, opacity·mask)`. */
function applyPassThroughParticipation(
  before: Float64Array,
  after: Float64Array,
  rect: Rect,
  opacity: number,
  mask: Uint8ClampedArray | Uint8Array | null,
  canvas: CompositeCanvas,
): void {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const k = opacity * maskValueAt(mask, canvas, x, y);
      if (k === 1) continue;
      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      for (let c = 0; c < 4; c++) {
        after[dst + c] =
          k === 0 ? before[dst + c]! : before[dst + c]! + (after[dst + c]! - before[dst + c]!) * k;
      }
    }
  }
}

/**
 * Composite an already-premultiplied same-size source buffer onto `out` as one
 * layer. This is shared by isolated groups and completed clipping chains.
 */
function compositePremultipliedSource(
  out: Float64Array,
  source: Float64Array,
  rect: Rect,
  blendMode: BlendMode,
  opacity: number,
  mask: Uint8ClampedArray | Uint8Array | null,
  canvas: CompositeCanvas,
): void {
  const blend = BLEND_FUNCTIONS[blendMode];
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      const sourceAlpha = source[dst + 3]!;
      const as = sourceAlpha * opacity * maskValueAt(mask, canvas, x, y);
      if (as === 0) continue;

      const ab = out[dst + 3]!;
      for (let c = 0; c < 3; c++) {
        const cs = sourceAlpha > 0 ? source[dst + c]! / sourceAlpha : 0;
        const cbP = out[dst + c]!;
        const cb = ab > 0 ? cbP / ab : 0;
        out[dst + c] = cs * as * (1 - ab) + cbP * (1 - as) + as * ab * blend(cb, cs);
      }
      out[dst + 3] = as + ab * (1 - as);
    }
  }
}

/**
 * Composite one clipping chain. The base's opacity is deliberately not applied
 * while building the chain buffer: architecture §3 applies it once, to the
 * chain as a whole, in the final participation step.
 */
function compositeClippingChain(
  out: Float64Array,
  rect: Rect,
  base: Layer,
  clipped: readonly Layer[],
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): void {
  const chain = new Float64Array(out.length);
  compositeLayer(chain, rect, clippingBaseForShape(base), buffers, canvas);

  for (const layer of clipped) {
    if (!layer.visible) continue;
    if (layer.kind === 'pixel') {
      compositeClippedPixelLayer(chain, rect, layer, buffers, canvas);
    } else if (layer.kind === 'adjustment') {
      // Adjustment layers are already alpha-preserving. Applying the ordinary
      // adjustment rule to the chain buffer scopes them to the base and the
      // clipped layers below them, with no effect where the base is transparent.
      compositeAdjustmentLayer(chain, rect, layer, buffers, canvas);
    } else {
      throw new RangeError(`Group ${layer.id} cannot be a clipped layer`);
    }
  }

  compositePremultipliedSource(
    out,
    chain,
    rect,
    clippingChainBlendMode(base),
    base.opacity,
    null,
    canvas,
  );
}

/**
 * Step 1 of the architecture's clipping-chain rule: the base is composited
 * with Normal blend and opacity 1, but with its own mask. For a group base the
 * internal group structure is preserved; only its participation is forced.
 */
function clippingBaseForShape(base: Layer): Layer {
  if (base.kind === 'pixel') return { ...base, opacity: 1, blendMode: 'normal' };
  if (base.kind === 'adjustment') return { ...base, opacity: 1, blendMode: 'normal' };
  const blendMode: GroupLayer['blendMode'] =
    base.blendMode === 'pass-through' ? 'pass-through' : 'normal';
  return { ...base, opacity: 1, blendMode };
}

/**
 * The final participation mode of a clipping chain. Pass Through is valid only
 * as a group composition mode and has no `B(cb, cs)` function, so a Pass
 * Through group base participates as Normal once its chain has been isolated.
 */
function clippingChainBlendMode(base: Layer): BlendMode {
  if (base.kind === 'group') {
    return base.blendMode === 'pass-through' ? 'normal' : base.blendMode;
  }
  return base.blendMode;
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
  const mask = requireMask(layer, buffers, canvas);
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
      const as = (pixels[src + 3]! / 255) * opacity * maskValueAt(mask, canvas, x, y);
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

/** Alpha-preserving source-atop compositing for a clipped pixel layer. */
function compositeClippedPixelLayer(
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
  const mask = requireMask(layer, buffers, canvas);
  const blend = BLEND_FUNCTIONS[layer.blendMode];
  const opacity = layer.opacity;
  if (opacity <= 0) return;

  const x0 = Math.max(rect.x, layer.offsetX);
  const y0 = Math.max(rect.y, layer.offsetY);
  const x1 = Math.min(rect.x + rect.width, layer.offsetX + layer.width);
  const y1 = Math.min(rect.y + rect.height, layer.offsetY + layer.height);

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const src = ((y - layer.offsetY) * layer.width + (x - layer.offsetX)) * 4;
      const as = (pixels[src + 3]! / 255) * opacity * maskValueAt(mask, canvas, x, y);
      if (as === 0) continue;

      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      const ab = out[dst + 3]!;
      if (ab === 0) continue;
      for (let c = 0; c < 3; c++) {
        const cs = pixels[src + c]! / 255;
        const cbP = out[dst + c]!;
        const cb = cbP / ab;
        out[dst + c] = cbP * (1 - as) + as * ab * blend(cb, cs);
      }
      // Alpha is unchanged: the base owns the clipping chain's coverage.
    }
  }
}

type AdjustmentKernel = (r: number, g: number, b: number, x: number, y: number) => Rgb;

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
    default: {
      const apply = prepareExtendedAdjustment(adjustment);
      const out: MutableRgb = [0, 0, 0];
      return (r, g, b, x, y) => {
        apply(r, g, b, x, y, out);
        return out;
      };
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
  const mask = requireMask(layer, buffers, canvas);
  const opacity = layer.opacity;
  if (opacity <= 0) return;
  const adjust = adjustmentKernel(layer.adjustment);
  const blend = BLEND_FUNCTIONS[layer.blendMode];

  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const ny = (y + 0.5) / canvas.height;
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const k = opacity * maskValueAt(mask, canvas, x, y);
      if (k === 0) continue;
      const dst = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
      const ab = out[dst + 3]!;
      if (ab <= 0) continue;

      const cb: Rgb = [out[dst]! / ab, out[dst + 1]! / ab, out[dst + 2]! / ab];
      const adjusted = adjust(cb[0] * 255, cb[1] * 255, cb[2] * 255, (x + 0.5) / canvas.width, ny);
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

function requireMask(
  layer: Layer,
  buffers: PixelBuffers,
  canvas: CompositeCanvas,
): Uint8ClampedArray | Uint8Array | null {
  return layer.mask && layer.mask.enabled
    ? requireBuffer(buffers, layer.mask.buffer, canvas.width * canvas.height, layer.id)
    : null;
}

function maskValueAt(
  mask: Uint8ClampedArray | Uint8Array | null,
  canvas: CompositeCanvas,
  x: number,
  y: number,
): number {
  return mask ? mask[y * canvas.width + x]! / 255 : 1;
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
