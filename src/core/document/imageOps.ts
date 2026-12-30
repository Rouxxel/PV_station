// Whole-document image operations (Crop, Image Size, Canvas Size, Rotate, Flip, Trim and
// Reveal All). Every operation is pure: it takes the document and its buffers
// and returns the new document plus the buffers it changed, never mutating its inputs.
//
// Shared contract (`ImageOpResult`):
// - `doc` is the new document (layer tree, size, guides and selection updated together).
// - `buffers` holds only the buffers whose pixels changed, under their existing ids: an image op
//   replaces a buffer's array, it never renames buffers. Unchanged buffers are not listed (and
//   may still be referenced by a layer whose placement changed).
// The undoable store command (`state/actions/imageOps.ts`) swaps those arrays in and out of the
// buffer store, so undo restores the exact old bytes.
//
// Crop (`crop`):
// - The rectangle is snapped to whole pixels (edges rounded) and clipped to the canvas; an empty
//   result throws. The document takes the rectangle's size.
// - Every pixel layer's offset shifts by −rect.x / −rect.y.
// - `deleteCropped: true` cuts each pixel layer's buffer to the new canvas. A layer left with no
//   pixel on the canvas becomes a 1×1 transparent buffer at 0,0 (layers are never 0-sized).
//   `deleteCropped: false` keeps every buffer as it is: pixels outside the canvas survive (Reveal
//   All can bring them back).
// - Masks are document-sized, so they are cut to the new canvas in both modes.
// - Guides shift by −x / −y (axis `'x'` = a vertical guide at an x position); guides that end up
//   outside `[0, size]` are removed.
// - The selection is cut to the new canvas too; nothing left selected = no selection (null).
//
// Image Size (`imageSize`), Canvas Size (`canvasSize`) and the later exact/canvas-bounds
// operations document their rules on the functions.

import type { Rgb } from '../color/convert';
import { compositeDocument } from '../compositing/reference';
import { resample, resampleAlpha, type ResampleMethod } from '../geometry/resample';
import type { Mat3 } from '../geometry/viewport';
import { computeBounds } from '../selection/selection';
import { isValidDocumentSize } from './ops';
import { flatten } from './tree';
import type { BufferId, Document, Guide, Layer, PixelLayer, Rect, Selection } from './types';

/** CPU pixel or mask buffer (RGBA8 for pixel layers, 8-bit for masks and selections). */
export type Pixels = Uint8ClampedArray | Uint8Array;

/** Read-only view of a buffer store. */
export type BufferSource = ReadonlyMap<BufferId, Pixels>;

/** What every image operation returns: the new document and the buffers it replaced. */
export interface ImageOpResult {
  doc: Document;
  /** Changed buffers only, under their existing ids (new arrays; inputs are untouched). */
  buffers: Map<BufferId, Pixels>;
}

export interface CropOptions {
  /** Cut pixel layers to the new canvas (true) or keep their pixels outside it (false). */
  deleteCropped: boolean;
}

/** Whole-pixel rectangle `rect` clipped to the `width` × `height` canvas (may be empty). */
export function clipToCanvas(rect: Rect, width: number, height: number): Rect {
  const x0 = Math.max(0, Math.min(width, Math.round(rect.x)));
  const y0 = Math.max(0, Math.min(height, Math.round(rect.y)));
  const x1 = Math.max(0, Math.min(width, Math.round(rect.x + rect.width)));
  const y1 = Math.max(0, Math.min(height, Math.round(rect.y + rect.height)));
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

/** Intersection of two whole-pixel rectangles (zero size when they do not overlap). */
function intersect(a: Rect, b: Rect): Rect {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

/**
 * Copies `region` (in the source's own pixels, inside it) out of a `width`-wide buffer with
 * `channels` bytes per pixel into a new array of the same type.
 */
export function extractRegion<T extends Pixels>(
  pixels: T,
  width: number,
  channels: number,
  region: Rect,
): T {
  const out = new (pixels.constructor as new (length: number) => T)(
    region.width * region.height * channels,
  );
  const rowBytes = region.width * channels;
  for (let y = 0; y < region.height; y++) {
    const start = ((region.y + y) * width + region.x) * channels;
    out.set(pixels.subarray(start, start + rowBytes), y * rowBytes);
  }
  return out;
}

function requireBuffer(buffers: BufferSource, id: BufferId, bytes: number): Pixels {
  const pixels = buffers.get(id);
  if (!pixels) throw new Error(`Buffer not found: ${id}`);
  if (pixels.length !== bytes) {
    throw new RangeError(`Buffer ${id} has ${pixels.length} bytes, expected ${bytes}`);
  }
  return pixels;
}

function cropGuides(guides: readonly Guide[], rect: Rect): Guide[] {
  const out: Guide[] = [];
  for (const guide of guides) {
    const position = guide.position - (guide.axis === 'x' ? rect.x : rect.y);
    const size = guide.axis === 'x' ? rect.width : rect.height;
    if (position >= 0 && position <= size) out.push({ ...guide, position });
  }
  return out;
}

function cropSelection(selection: Selection | null, doc: Document, rect: Rect): Selection | null {
  if (!selection || selection.width !== doc.width || selection.height !== doc.height) return null;
  const alpha = extractRegion(selection.alpha, selection.width, 1, rect);
  const bounds = computeBounds(alpha, rect.width, rect.height);
  return bounds ? { width: rect.width, height: rect.height, alpha, bounds } : null;
}

/**
 * Crops the document to `rect` (document px; snapped to whole pixels and clipped to the canvas).
 * See the module comment for how layers, masks, guides and the selection follow.
 * Throws a RangeError when the clipped rectangle is empty.
 */
export function crop(
  doc: Document,
  buffers: BufferSource,
  rect: Rect,
  options: CropOptions,
): ImageOpResult {
  const r = clipToCanvas(rect, doc.width, doc.height);
  if (r.width <= 0 || r.height <= 0) {
    throw new RangeError(
      `Crop rectangle ${rect.x},${rect.y} ${rect.width}x${rect.height} is empty on the canvas`,
    );
  }
  const changed = new Map<BufferId, Pixels>();
  const full = r.x === 0 && r.y === 0 && r.width === doc.width && r.height === doc.height;

  const cropMask = (layer: Layer): Layer['mask'] => {
    if (!layer.mask || full) return layer.mask;
    const id = layer.mask.buffer;
    if (!changed.has(id)) {
      const pixels = requireBuffer(buffers, id, doc.width * doc.height);
      changed.set(id, extractRegion(pixels, doc.width, 1, r));
    }
    return layer.mask;
  };

  const visit = (layers: readonly Layer[]): Layer[] =>
    layers.map((layer): Layer => {
      const mask = cropMask(layer);
      if (layer.kind === 'group') return { ...layer, mask, children: visit(layer.children) };
      if (layer.kind !== 'pixel') return { ...layer, mask };
      const offsetX = layer.offsetX - r.x;
      const offsetY = layer.offsetY - r.y;
      if (!options.deleteCropped) return { ...layer, mask, offsetX, offsetY };
      const bounds = {
        x: layer.offsetX,
        y: layer.offsetY,
        width: layer.width,
        height: layer.height,
      };
      const kept = intersect(bounds, r);
      if (kept.width === layer.width && kept.height === layer.height) {
        return { ...layer, mask, offsetX, offsetY };
      }
      if (retainsPixelSource(layer)) {
        throw new RangeError('Rasterize text or bake photo framing before cropping its pixels');
      }
      const pixels = requireBuffer(buffers, layer.buffer, layer.width * layer.height * 4);
      if (kept.width <= 0 || kept.height <= 0) {
        changed.set(layer.buffer, new (pixels.constructor as new (n: number) => Pixels)(4));
        return { ...layer, mask, width: 1, height: 1, offsetX: 0, offsetY: 0 };
      }
      const region = {
        x: kept.x - layer.offsetX,
        y: kept.y - layer.offsetY,
        width: kept.width,
        height: kept.height,
      };
      changed.set(layer.buffer, extractRegion(pixels, layer.width, 4, region));
      return {
        ...layer,
        mask,
        width: kept.width,
        height: kept.height,
        offsetX: kept.x - r.x,
        offsetY: kept.y - r.y,
      };
    });

  const next: Document = {
    ...doc,
    width: r.width,
    height: r.height,
    layers: visit(doc.layers),
    guides: cropGuides(doc.guides, r),
    selection: full ? doc.selection : cropSelection(doc.selection, doc, r),
  };
  return { doc: next, buffers: changed };
}

/** Direct raster edits would invalidate an editable source attached to the display buffer. */
export function retainsPixelSource(layer: PixelLayer): boolean {
  return layer.text !== undefined || layer.framing !== undefined;
}

export function hasRetainedPixelSources(doc: Document): boolean {
  return flatten(doc.layers).some((layer) => layer.kind === 'pixel' && retainsPixelSource(layer));
}

function requireRasterLayers(doc: Document): void {
  if (hasRetainedPixelSources(doc)) {
    throw new RangeError('Rasterize text or bake photo framing before transforming its pixels');
  }
}

// --- Image Size ------------------------------------------------------------------------------

export interface ImageSizeOptions {
  /** New document size in px (1..16384). Ignored when `resample` is false. */
  width: number;
  height: number;
  /** New resolution (metadata only, > 0). */
  ppi: number;
  /** True: resample every buffer to the new size. False: only the PPI changes. */
  resample: boolean;
  method: ResampleMethod;
}

function assertDocumentSize(width: number, height: number): void {
  if (!isValidDocumentSize(width) || !isValidDocumentSize(height)) {
    throw new RangeError(`Document size ${width}x${height} is out of range`);
  }
}

/**
 * Inverse map (destination → source) for a buffer placed at `srcOffset` in the old document
 * and at `dstOffset` in the new one, for a document scale of `sx` × `sy`.
 */
function scaledInverse(
  sx: number,
  sy: number,
  srcOffsetX: number,
  srcOffsetY: number,
  dstOffsetX: number,
  dstOffsetY: number,
): Mat3 {
  return [
    1 / sx,
    0,
    0,
    0,
    1 / sy,
    0,
    dstOffsetX / sx - srcOffsetX,
    dstOffsetY / sy - srcOffsetY,
    1,
  ];
}

/**
 * Resamples the whole document by `options.width / doc.width` × `options.height / doc.height`
 * (`resample: true`), or only sets the PPI (`resample: false`: pixels, size and layers stay as
 * they are). Throws a RangeError for a size outside 1..16384 or a non-positive PPI.
 *
 * With resampling:
 * - Every pixel layer's edges are scaled and rounded independently (`Math.round` on the left,
 *   top, right and bottom edge, at least 1 px): layers that touched stay touching and a layer
 *   covering the canvas covers the new canvas exactly. Its pixels are resampled through the exact
 *   document scale (not its rounded size), so content stays aligned between layers.
 * - Resampling uses the reference pixel-centre inverse map directly; samples outside a buffer
 *   are transparent, exactly as `core/geometry/resample.ts` defines.
 * - Masks and the selection are resampled to the new document size (`resampleAlpha`, same
 *   method); a selection left empty becomes null. Guides scale with their axis.
 * - Resampling is the CPU reference (`core/geometry/resample.ts`): deterministic and exactly
 *   what the tests compare against.
 */
export function imageSize(
  doc: Document,
  buffers: BufferSource,
  options: ImageSizeOptions,
): ImageOpResult {
  if (!Number.isFinite(options.ppi) || options.ppi <= 0) {
    throw new RangeError(`PPI ${options.ppi} must be positive`);
  }
  if (!options.resample) {
    return { doc: { ...doc, ppi: options.ppi }, buffers: new Map() };
  }
  const { width, height, method } = options;
  assertDocumentSize(width, height);
  const sx = width / doc.width;
  const sy = height / doc.height;
  const changed = new Map<BufferId, Pixels>();
  const same = width === doc.width && height === doc.height;
  if (!same) requireRasterLayers(doc);

  const resizeMask = (layer: Layer): void => {
    if (!layer.mask || same) return;
    const id = layer.mask.buffer;
    if (changed.has(id)) return;
    const pixels = requireBuffer(buffers, id, doc.width * doc.height);
    const map = scaledInverse(sx, sy, 0, 0, 0, 0);
    changed.set(id, resampleAlpha(pixels, doc.width, doc.height, width, height, map, method));
  };

  const visit = (layers: readonly Layer[]): Layer[] =>
    layers.map((layer): Layer => {
      resizeMask(layer);
      if (layer.kind === 'group') return { ...layer, children: visit(layer.children) };
      if (layer.kind !== 'pixel' || same) return layer;
      const x0 = Math.round(layer.offsetX * sx);
      const y0 = Math.round(layer.offsetY * sy);
      const w = Math.max(1, Math.round((layer.offsetX + layer.width) * sx) - x0);
      const h = Math.max(1, Math.round((layer.offsetY + layer.height) * sy) - y0);
      const pixels = requireBuffer(buffers, layer.buffer, layer.width * layer.height * 4);
      const map = scaledInverse(sx, sy, layer.offsetX, layer.offsetY, x0, y0);
      changed.set(layer.buffer, resample(pixels, layer.width, layer.height, w, h, map, method));
      return { ...layer, width: w, height: h, offsetX: x0, offsetY: y0 };
    });

  let selection = doc.selection;
  if (!same && selection) {
    if (selection.width !== doc.width || selection.height !== doc.height) {
      selection = null;
    } else {
      const map = scaledInverse(sx, sy, 0, 0, 0, 0);
      const alpha = resampleAlpha(
        selection.alpha,
        doc.width,
        doc.height,
        width,
        height,
        map,
        method,
      );
      const bounds = computeBounds(alpha, width, height);
      selection = bounds ? { width, height, alpha, bounds } : null;
    }
  }

  const next: Document = {
    ...doc,
    width,
    height,
    ppi: options.ppi,
    layers: visit(doc.layers),
    guides: same
      ? doc.guides
      : doc.guides.map((guide) => ({
          ...guide,
          position: guide.position * (guide.axis === 'x' ? sx : sy),
        })),
    selection,
  };
  return { doc: next, buffers: changed };
}

// --- Canvas Size -----------------------------------------------------------------------------

/** The 9 anchor points, row by row from the top left. */
export const CANVAS_ANCHORS = [
  'top-left',
  'top',
  'top-right',
  'left',
  'center',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
] as const;

export type CanvasAnchor = (typeof CANVAS_ANCHORS)[number];

/** Colour of the area a canvas extension adds to the background layer. */
export type CanvasExtension = Rgb | 'transparent';

export interface CanvasSizeOptions {
  /** New document size in px (1..16384). */
  width: number;
  height: number;
  /** Where the old canvas sits in the new one. */
  anchor: CanvasAnchor;
  extension: CanvasExtension;
}

/**
 * Where the old canvas's top-left corner lands in the new canvas: 0 at the left/top anchors,
 * the full difference at the right/bottom ones and `floor(difference / 2)` in the middle
 * (negative when the canvas shrinks).
 */
export function anchorOffset(
  anchor: CanvasAnchor,
  oldWidth: number,
  oldHeight: number,
  newWidth: number,
  newHeight: number,
): { x: number; y: number } {
  const index = CANVAS_ANCHORS.indexOf(anchor);
  if (index < 0) throw new RangeError(`Unknown anchor ${String(anchor)}`);
  const column = index % 3;
  const row = Math.floor(index / 3);
  const place = (step: number, diff: number) =>
    step === 0 ? 0 : step === 2 ? diff : Math.floor(diff / 2);
  return { x: place(column, newWidth - oldWidth), y: place(row, newHeight - oldHeight) };
}

/**
 * The size Canvas Size targets: `width`/`height` as typed (absolute), or added to the current
 * size (relative; negative values shrink). The result is not range-checked.
 */
export function resolveCanvasSize(
  current: { width: number; height: number },
  input: { width: number; height: number; relative: boolean },
): { width: number; height: number } {
  return input.relative
    ? { width: current.width + input.width, height: current.height + input.height }
    : { width: input.width, height: input.height };
}

/**
 * The background-style layer a canvas extension fills: the bottom root layer, when it is a
 * pixel layer covering exactly the whole canvas with every pixel fully opaque. Null otherwise
 * (a transparent document has no background: the new area stays transparent).
 */
export function backgroundLayer(doc: Document, buffers: BufferSource): PixelLayer | null {
  const bottom = doc.layers[0];
  if (
    !bottom ||
    bottom.kind !== 'pixel' ||
    retainsPixelSource(bottom) ||
    bottom.offsetX !== 0 ||
    bottom.offsetY !== 0 ||
    bottom.width !== doc.width ||
    bottom.height !== doc.height
  ) {
    return null;
  }
  const pixels = buffers.get(bottom.buffer);
  if (!pixels || pixels.length !== doc.width * doc.height * 4) return null;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return null;
  return bottom;
}

/**
 * New `width` × `height` buffer (`channels` per pixel) filled with `fill`, with the old
 * `oldWidth` × `oldHeight` buffer copied in at (`dx`, `dy`) and cut to the new size.
 */
function reframe<T extends Pixels>(
  pixels: T,
  oldWidth: number,
  oldHeight: number,
  width: number,
  height: number,
  dx: number,
  dy: number,
  channels: number,
  fill: readonly number[],
): T {
  const out = new (pixels.constructor as new (length: number) => T)(width * height * channels);
  if (fill.some((value) => value !== 0)) {
    for (let i = 0; i < out.length; i += channels) {
      for (let c = 0; c < channels; c++) out[i + c] = fill[c]!;
    }
  }
  const kept = intersect(
    { x: dx, y: dy, width: oldWidth, height: oldHeight },
    { x: 0, y: 0, width, height },
  );
  const rowBytes = kept.width * channels;
  for (let y = 0; y < kept.height; y++) {
    const src = ((kept.y - dy + y) * oldWidth + (kept.x - dx)) * channels;
    out.set(pixels.subarray(src, src + rowBytes), ((kept.y + y) * width + kept.x) * channels);
  }
  return out;
}

/**
 * Changes the canvas to `width` × `height`, placing the old canvas at its anchor. Throws a
 * RangeError for a size outside 1..16384.
 * - Every pixel layer keeps its pixels and shifts by the anchor offset (pixels that leave the
 *   canvas survive, transparent around them) — except the background layer (`backgroundLayer`),
 *   which is redrawn at the new canvas size: the added area takes the extension colour (or stays
 *   transparent) and a shrink cuts it.
 * - Masks are document-sized: they are reframed the same way, the added area revealing (255)
 *   so the extension does not hide anything new.
 * - Guides shift; those outside `[0, size]` are removed. The selection shifts and is cut to the
 *   new canvas (nothing left = null).
 */
export function canvasSize(
  doc: Document,
  buffers: BufferSource,
  options: CanvasSizeOptions,
): ImageOpResult {
  const { width, height } = options;
  assertDocumentSize(width, height);
  const { x: dx, y: dy } = anchorOffset(options.anchor, doc.width, doc.height, width, height);
  const changed = new Map<BufferId, Pixels>();
  const same = width === doc.width && height === doc.height;
  if (same) return { doc, buffers: changed };
  const background = backgroundLayer(doc, buffers);
  const extension = options.extension;
  const fill =
    extension === 'transparent' ? [0, 0, 0, 0] : [extension.r, extension.g, extension.b, 255];

  const reframeMask = (layer: Layer): void => {
    if (!layer.mask || changed.has(layer.mask.buffer)) return;
    const id = layer.mask.buffer;
    const pixels = requireBuffer(buffers, id, doc.width * doc.height);
    changed.set(id, reframe(pixels, doc.width, doc.height, width, height, dx, dy, 1, [255]));
  };

  const visit = (layers: readonly Layer[]): Layer[] =>
    layers.map((layer): Layer => {
      reframeMask(layer);
      if (layer.kind === 'group') return { ...layer, children: visit(layer.children) };
      if (layer.kind !== 'pixel') return layer;
      if (layer === background) {
        const pixels = requireBuffer(buffers, layer.buffer, doc.width * doc.height * 4);
        changed.set(
          layer.buffer,
          reframe(pixels, doc.width, doc.height, width, height, dx, dy, 4, fill),
        );
        return { ...layer, width, height, offsetX: 0, offsetY: 0 };
      }
      return { ...layer, offsetX: layer.offsetX + dx, offsetY: layer.offsetY + dy };
    });

  const guides: Guide[] = [];
  for (const guide of doc.guides) {
    const position = guide.position + (guide.axis === 'x' ? dx : dy);
    const size = guide.axis === 'x' ? width : height;
    if (position >= 0 && position <= size) guides.push({ ...guide, position });
  }

  let selection: Selection | null = null;
  const old = doc.selection;
  if (old && old.width === doc.width && old.height === doc.height) {
    const alpha = reframe(old.alpha, doc.width, doc.height, width, height, dx, dy, 1, [0]);
    const bounds = computeBounds(alpha, width, height);
    selection = bounds ? { width, height, alpha, bounds } : null;
  }

  const next: Document = {
    ...doc,
    width,
    height,
    layers: visit(doc.layers),
    guides,
    selection,
  };
  return { doc: next, buffers: changed };
}

// --- Rotate and Flip -------------------------------------------------------------------------

/** Exact canvas rotations (no resampling). */
export type RotateCanvasRotation = '90cw' | '90ccw' | '180';

/** Exact canvas flips (no resampling). */
export type FlipCanvasAxis = 'horizontal' | 'vertical';

type ExactPixelOp = 'rotate-cw' | 'rotate-ccw' | 'rotate-180' | 'flip-horizontal' | 'flip-vertical';

function exactDimensions(
  width: number,
  height: number,
  op: ExactPixelOp,
): { width: number; height: number } {
  return op === 'rotate-cw' || op === 'rotate-ccw'
    ? { width: height, height: width }
    : { width, height };
}

/**
 * Exact whole-pixel permutation of a `width` × `height` buffer. The output array has the same
 * concrete typed-array type as the input; no sample is interpolated or otherwise changed.
 */
function permuteExact<T extends Pixels>(
  pixels: T,
  width: number,
  height: number,
  channels: number,
  op: ExactPixelOp,
): T {
  const { width: outWidth, height: outHeight } = exactDimensions(width, height, op);
  const out = new (pixels.constructor as new (length: number) => T)(
    outWidth * outHeight * channels,
  );
  // Destination coordinates are affine in the source coordinates with coefficients in {-1,0,1}.
  let ax = 0;
  let bx = 0;
  let cx = 0;
  let ay = 0;
  let by = 0;
  let cy = 0;
  switch (op) {
    case 'rotate-cw':
      bx = -1;
      cx = height - 1;
      ay = 1;
      break;
    case 'rotate-ccw':
      bx = 1;
      ay = -1;
      cy = width - 1;
      break;
    case 'rotate-180':
      ax = -1;
      cx = width - 1;
      by = -1;
      cy = height - 1;
      break;
    case 'flip-horizontal':
      ax = -1;
      cx = width - 1;
      by = 1;
      break;
    case 'flip-vertical':
      ax = 1;
      by = -1;
      cy = height - 1;
      break;
  }
  for (let y = 0; y < height; y++) {
    const rowX = cx + bx * y;
    const rowY = cy + by * y;
    for (let x = 0; x < width; x++) {
      const dx = rowX + ax * x;
      const dy = rowY + ay * x;
      const source = (y * width + x) * channels;
      const target = (dy * outWidth + dx) * channels;
      for (let c = 0; c < channels; c++) out[target + c] = pixels[source + c]!;
    }
  }
  return out;
}

function transformPixelPlacement(
  layer: PixelLayer,
  docWidth: number,
  docHeight: number,
  op: ExactPixelOp,
): { width: number; height: number; offsetX: number; offsetY: number } {
  switch (op) {
    case 'rotate-cw':
      return {
        width: layer.height,
        height: layer.width,
        offsetX: docHeight - layer.offsetY - layer.height,
        offsetY: layer.offsetX,
      };
    case 'rotate-ccw':
      return {
        width: layer.height,
        height: layer.width,
        offsetX: layer.offsetY,
        offsetY: docWidth - layer.offsetX - layer.width,
      };
    case 'rotate-180':
      return {
        width: layer.width,
        height: layer.height,
        offsetX: docWidth - layer.offsetX - layer.width,
        offsetY: docHeight - layer.offsetY - layer.height,
      };
    case 'flip-horizontal':
      return {
        width: layer.width,
        height: layer.height,
        offsetX: docWidth - layer.offsetX - layer.width,
        offsetY: layer.offsetY,
      };
    case 'flip-vertical':
      return {
        width: layer.width,
        height: layer.height,
        offsetX: layer.offsetX,
        offsetY: docHeight - layer.offsetY - layer.height,
      };
  }
}

/** Continuous document-coordinate transform of one guide (`axis: 'x'` is a vertical guide). */
function transformGuide(
  guide: Guide,
  docWidth: number,
  docHeight: number,
  op: ExactPixelOp,
): Guide {
  switch (op) {
    case 'rotate-cw':
      return guide.axis === 'x'
        ? { ...guide, axis: 'y', position: guide.position }
        : { ...guide, axis: 'x', position: docHeight - guide.position };
    case 'rotate-ccw':
      return guide.axis === 'x'
        ? { ...guide, axis: 'y', position: docWidth - guide.position }
        : { ...guide, axis: 'x', position: guide.position };
    case 'rotate-180':
      return {
        ...guide,
        position: (guide.axis === 'x' ? docWidth : docHeight) - guide.position,
      };
    case 'flip-horizontal':
      return guide.axis === 'x' ? { ...guide, position: docWidth - guide.position } : { ...guide };
    case 'flip-vertical':
      return guide.axis === 'y' ? { ...guide, position: docHeight - guide.position } : { ...guide };
  }
}

function transformSelectionExact(
  selection: Selection | null,
  doc: Document,
  op: ExactPixelOp,
): Selection | null {
  if (!selection || selection.width !== doc.width || selection.height !== doc.height) return null;
  const { width, height } = exactDimensions(doc.width, doc.height, op);
  const alpha = permuteExact(selection.alpha, doc.width, doc.height, 1, op);
  const bounds = computeBounds(alpha, width, height);
  return bounds ? { width, height, alpha, bounds } : null;
}

/**
 * Applies one exact pixel permutation to every pixel-layer buffer, every document-sized mask and
 * the selection, and maps layer offsets and guides through the same canvas transform. Pixel
 * layers keep their whole buffers, including pixels outside the canvas.
 */
function exactCanvasTransform(
  doc: Document,
  buffers: BufferSource,
  op: ExactPixelOp,
): ImageOpResult {
  requireRasterLayers(doc);
  const { width, height } = exactDimensions(doc.width, doc.height, op);
  const changed = new Map<BufferId, Pixels>();

  const transformMask = (layer: Layer): void => {
    if (!layer.mask || changed.has(layer.mask.buffer)) return;
    const id = layer.mask.buffer;
    const pixels = requireBuffer(buffers, id, doc.width * doc.height);
    changed.set(id, permuteExact(pixels, doc.width, doc.height, 1, op));
  };

  const visit = (layers: readonly Layer[]): Layer[] =>
    layers.map((layer): Layer => {
      transformMask(layer);
      if (layer.kind === 'group') return { ...layer, children: visit(layer.children) };
      if (layer.kind !== 'pixel') return layer;
      const pixels = requireBuffer(buffers, layer.buffer, layer.width * layer.height * 4);
      changed.set(layer.buffer, permuteExact(pixels, layer.width, layer.height, 4, op));
      return { ...layer, ...transformPixelPlacement(layer, doc.width, doc.height, op) };
    });

  const next: Document = {
    ...doc,
    width,
    height,
    layers: visit(doc.layers),
    guides: doc.guides.map((guide) => transformGuide(guide, doc.width, doc.height, op)),
    selection: transformSelectionExact(doc.selection, doc, op),
  };
  return { doc: next, buffers: changed };
}

/**
 * Image > Rotate Canvas: an exact 90° clockwise, 90° counter-clockwise or 180° permutation of
 * the whole canvas. Width and height swap for the quarter turns; no resampling takes place.
 */
export function rotateCanvas(
  doc: Document,
  buffers: BufferSource,
  rotation: RotateCanvasRotation,
): ImageOpResult {
  const op = rotation === '90cw' ? 'rotate-cw' : rotation === '90ccw' ? 'rotate-ccw' : 'rotate-180';
  return exactCanvasTransform(doc, buffers, op);
}

/** Image > Flip Canvas Horizontal / Vertical: an exact mirror of the whole canvas. */
export function flipCanvas(
  doc: Document,
  buffers: BufferSource,
  axis: FlipCanvasAxis,
): ImageOpResult {
  return exactCanvasTransform(
    doc,
    buffers,
    axis === 'horizontal' ? 'flip-horizontal' : 'flip-vertical',
  );
}

// --- Trim ------------------------------------------------------------------------------------

/** What Trim removes: transparent border pixels, or pixels exactly equal to the top-left one. */
export type TrimBasedOn = 'transparent' | 'top-left-pixel';

export interface TrimOptions {
  basedOn: TrimBasedOn;
  top: boolean;
  bottom: boolean;
  left: boolean;
  right: boolean;
}

function stripUniform(
  pixels: Uint8ClampedArray,
  basedOn: TrimBasedOn,
  key: readonly number[] | null,
): boolean {
  for (let i = 0; i < pixels.length; i += 4) {
    if (basedOn === 'transparent') {
      if (pixels[i + 3] !== 0) return false;
    } else {
      for (let c = 0; c < 4; c++) if (pixels[i + c] !== key?.[c]) return false;
    }
  }
  return true;
}

function compositeStrip(doc: Document, buffers: BufferSource, rect: Rect): Uint8ClampedArray {
  return compositeDocument(doc, buffers, { rect }).toStraightRgba8();
}

function rowUniform(
  doc: Document,
  buffers: BufferSource,
  y: number,
  basedOn: TrimBasedOn,
  key: readonly number[] | null,
): boolean {
  return stripUniform(
    compositeStrip(doc, buffers, { x: 0, y, width: doc.width, height: 1 }),
    basedOn,
    key,
  );
}

function columnUniform(
  doc: Document,
  buffers: BufferSource,
  x: number,
  basedOn: TrimBasedOn,
  key: readonly number[] | null,
): boolean {
  return stripUniform(
    compositeStrip(doc, buffers, { x, y: 0, width: 1, height: doc.height }),
    basedOn,
    key,
  );
}

/**
 * Image > Trim: finds the maximal uniform border in the flattened visible composite and crops it
 * away like Crop with Delete Cropped Pixels on. Each side is optional. A document whose whole
 * canvas is uniform is left unchanged (a 0-sized document cannot exist), as is one without a
 * removable border.
 */
export function trim(doc: Document, buffers: BufferSource, options: TrimOptions): ImageOpResult {
  const key =
    options.basedOn === 'top-left-pixel'
      ? Array.from(compositeStrip(doc, buffers, { x: 0, y: 0, width: 1, height: 1 }))
      : null;
  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  if (options.top) {
    while (top < doc.height && rowUniform(doc, buffers, top, options.basedOn, key)) top++;
  }
  if (options.bottom) {
    while (
      bottom < doc.height &&
      rowUniform(doc, buffers, doc.height - 1 - bottom, options.basedOn, key)
    ) {
      bottom++;
    }
  }
  if (options.left) {
    while (left < doc.width && columnUniform(doc, buffers, left, options.basedOn, key)) left++;
  }
  if (options.right) {
    while (
      right < doc.width &&
      columnUniform(doc, buffers, doc.width - 1 - right, options.basedOn, key)
    ) {
      right++;
    }
  }

  // Photoshop refuses a trim that would consume the whole canvas; this is a no-op too.
  if (left + right >= doc.width || top + bottom >= doc.height) {
    return { doc, buffers: new Map() };
  }
  const rect = {
    x: left,
    y: top,
    width: doc.width - left - right,
    height: doc.height - top - bottom,
  };
  if (rect.x === 0 && rect.y === 0 && rect.width === doc.width && rect.height === doc.height) {
    return { doc, buffers: new Map() };
  }
  return crop(doc, buffers, rect, { deleteCropped: true });
}

// --- Reveal All ------------------------------------------------------------------------------

function collectPixelLayers(layers: readonly Layer[], into: PixelLayer[] = []): PixelLayer[] {
  for (const layer of layers) {
    if (layer.kind === 'pixel') into.push(layer);
    if (layer.kind === 'group') collectPixelLayers(layer.children, into);
  }
  return into;
}

/**
 * Image > Reveal All: grows the canvas to the union of the current canvas and every pixel layer's
 * bounds — visible and hidden layers alike, so no pixels are ever discarded. Layer buffers are
 * kept byte-for-byte and only offsets shift; document-sized masks are extended with white (the
 * revealed area is not hidden), the selection is extended with transparency and guides shift.
 * Returns the input document unchanged when nothing lies outside the canvas.
 */
export function revealAll(doc: Document, buffers: BufferSource): ImageOpResult {
  const pixels = collectPixelLayers(doc.layers);
  if (pixels.length === 0) return { doc, buffers: new Map() };
  let minX = 0;
  let minY = 0;
  let maxX = doc.width;
  let maxY = doc.height;
  for (const layer of pixels) {
    minX = Math.min(minX, layer.offsetX);
    minY = Math.min(minY, layer.offsetY);
    maxX = Math.max(maxX, layer.offsetX + layer.width);
    maxY = Math.max(maxY, layer.offsetY + layer.height);
  }
  const left = Math.floor(minX);
  const top = Math.floor(minY);
  const right = Math.ceil(maxX);
  const bottom = Math.ceil(maxY);
  if (left === 0 && top === 0 && right === doc.width && bottom === doc.height) {
    return { doc, buffers: new Map() };
  }
  const width = right - left;
  const height = bottom - top;
  assertDocumentSize(width, height);
  const dx = -left;
  const dy = -top;
  const changed = new Map<BufferId, Pixels>();

  const extendMask = (layer: Layer): void => {
    if (!layer.mask || changed.has(layer.mask.buffer)) return;
    const id = layer.mask.buffer;
    const mask = requireBuffer(buffers, id, doc.width * doc.height);
    changed.set(id, reframe(mask, doc.width, doc.height, width, height, dx, dy, 1, [255]));
  };

  const visit = (layers: readonly Layer[]): Layer[] =>
    layers.map((layer): Layer => {
      extendMask(layer);
      if (layer.kind === 'group') return { ...layer, children: visit(layer.children) };
      if (layer.kind !== 'pixel') return layer;
      return { ...layer, offsetX: layer.offsetX + dx, offsetY: layer.offsetY + dy };
    });

  let selection = doc.selection;
  if (selection) {
    if (selection.width === doc.width && selection.height === doc.height) {
      const alpha = reframe(selection.alpha, doc.width, doc.height, width, height, dx, dy, 1, [0]);
      const bounds = computeBounds(alpha, width, height);
      selection = bounds ? { width, height, alpha, bounds } : null;
    } else {
      selection = null;
    }
  }

  const next: Document = {
    ...doc,
    width,
    height,
    layers: visit(doc.layers),
    guides: doc.guides.map((guide) => ({
      ...guide,
      position: guide.position + (guide.axis === 'x' ? dx : dy),
    })),
    selection,
  };
  return { doc: next, buffers: changed };
}
