import type { PixelLayer, Rect, Selection } from '../document/types';
import { isEmpty, selectionClip, selectionFromAlpha } from '../selection/selection';
import {
  invertMat3,
  multiplyMat3,
  resample,
  resampleAlpha,
  translateMap,
  type ResampleMethod,
} from './resample';
import { quadBounds, transformMatrix, transformQuad, type TransformFields } from './transform';
import type { Mat3 } from './viewport';

type Pixels = Uint8ClampedArray | Uint8Array;

export interface TransformSourcePixels {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/** Bounds of the pixels with alpha > 0 in a straight RGBA buffer, or null. */
function contentBounds(pixels: Pixels, width: number, height: number): Rect | null {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] === 0) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

function crop(pixels: Pixels, width: number, rect: Rect): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y++) {
    const from = ((rect.y + y) * width + rect.x) * 4;
    out.set(pixels.subarray(from, from + rect.width * 4), y * rect.width * 4);
  }
  return out;
}

/**
 * Splits the layer into the part that stays (`base`) and the lifted source pixels (layer-space
 * bounds `rect`). Null when nothing visible would be transformed.
 */
export function liftSource(
  buffer: Pixels,
  layer: PixelLayer,
  selection: Selection | null,
): { base: Uint8ClampedArray | null; pixels: Uint8ClampedArray; rect: Rect } | null {
  const { width, height } = layer;
  if (!selection) {
    const rect = contentBounds(buffer, width, height);
    return rect ? { base: null, pixels: crop(buffer, width, rect), rect } : null;
  }
  const clip = selectionClip(selection, layer);
  const base = new Uint8ClampedArray(buffer);
  const floating = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = clip[i]!;
    if (s === 0) continue;
    const o = i * 4;
    const a = buffer[o + 3]!;
    if (a === 0) continue;
    const lifted = Math.round((a * s) / 255);
    const kept = a - lifted;
    base[o + 3] = kept;
    if (kept === 0) base.fill(0, o, o + 3);
    if (lifted === 0) continue;
    floating[o] = buffer[o]!;
    floating[o + 1] = buffer[o + 1]!;
    floating[o + 2] = buffer[o + 2]!;
    floating[o + 3] = lifted;
  }
  const rect = contentBounds(floating, width, height);
  return rect ? { base, pixels: crop(floating, width, rect), rect } : null;
}

/**
 * The layer after the transform: `base` (or transparent) with one resample of `source` placed
 * over it (straight-alpha source-over), clipped to the layer buffer, plus the changed rect in
 * layer pixels (null when nothing changed). Pure: exported for tests.
 */
export function renderTransform(input: {
  layer: { width: number; height: number; offsetX: number; offsetY: number };
  base: Pixels | null;
  source: TransformSourcePixels;
  sourceRect: Rect;
  fields: TransformFields;
  method: ResampleMethod;
}): { pixels: Uint8ClampedArray; rect: Rect | null } {
  const { layer, base, source, sourceRect, fields, method } = input;
  const { width, height, offsetX, offsetY } = layer;
  const out = base ? new Uint8ClampedArray(base) : new Uint8ClampedArray(width * height * 4);
  const forward = transformMatrix(sourceRect, fields);
  const bounds = quadBounds(transformQuad(sourceRect, fields));
  // Layer-space destination box, padded for the bicubic footprint, clipped to the layer.
  const dst = clip(
    Math.floor(bounds.x - offsetX) - 2,
    Math.floor(bounds.y - offsetY) - 2,
    Math.ceil(bounds.x + bounds.width - offsetX) + 2,
    Math.ceil(bounds.y + bounds.height - offsetY) + 2,
    width,
    height,
  );
  if (dst) {
    const inverse = multiplyMat3(
      translateMap(-sourceRect.x, -sourceRect.y),
      multiplyMat3(invertMat3(forward), translateMap(offsetX + dst.x, offsetY + dst.y)),
    );
    const patch = resample(
      source.pixels,
      source.width,
      source.height,
      dst.width,
      dst.height,
      inverse,
      method,
    );
    placeOver(out, width, patch, dst);
  }
  const lifted = {
    x: sourceRect.x - offsetX,
    y: sourceRect.y - offsetY,
    width: sourceRect.width,
    height: sourceRect.height,
  };
  return { pixels: out, rect: dst ? union(lifted, dst) : lifted };
}

/** The box [left, right) × [top, bottom) clipped to `width × height`, or null when empty. */
function clip(
  left: number,
  top: number,
  right: number,
  bottom: number,
  width: number,
  height: number,
): Rect | null {
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  const r = Math.min(width, right);
  const b = Math.min(height, bottom);
  return r > x && b > y ? { x, y, width: r - x, height: b - y } : null;
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** Straight-alpha source-over of `patch` (rect-sized) onto `out` (row width `width`). */
function placeOver(out: Uint8ClampedArray, width: number, patch: Uint8ClampedArray, rect: Rect) {
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const i = (y * rect.width + x) * 4;
      const fa = patch[i + 3]!;
      if (fa === 0) continue;
      const d = ((rect.y + y) * width + rect.x + x) * 4;
      const da = out[d + 3]!;
      if (fa === 255 || da === 0) {
        out[d] = patch[i]!;
        out[d + 1] = patch[i + 1]!;
        out[d + 2] = patch[i + 2]!;
        out[d + 3] = fa;
        continue;
      }
      const as = fa / 255;
      const keep = (da / 255) * (1 - as);
      const ao = as + keep;
      for (let c = 0; c < 3; c++) {
        out[d + c] = Math.round((patch[i + c]! * as + out[d + c]! * keep) / ao);
      }
      out[d + 3] = Math.round(ao * 255);
    }
  }
}

/** The selection carried through the transform (bilinear), or null when it left the canvas. */
export function transformedSelection(selection: Selection, forward: Mat3): Selection | null {
  const { width, height, alpha } = selection;
  const moved = resampleAlpha(alpha, width, height, width, height, invertMat3(forward), 'bilinear');
  const next = selectionFromAlpha(width, height, moved);
  return isEmpty(next) ? null : next;
}
