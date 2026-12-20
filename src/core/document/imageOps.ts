// Whole-document image operations (Crop now; Image Size, Canvas Size, Rotate, Flip, Trim and
// Reveal All extend this module). Every operation is pure: it takes the document and its buffers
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

import { computeBounds } from '../selection/selection';
import type { BufferId, Document, Guide, Layer, Rect, Selection } from './types';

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
