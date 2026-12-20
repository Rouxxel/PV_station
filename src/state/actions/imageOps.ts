// Undoable whole-document image operations on the active document (Crop, Image Size, Canvas
// Size, Rotate, Flip, Trim and Reveal All).
//
// Every operation is computed by the pure `core/document/imageOps.ts` and recorded through
// `commitImageOp`: ONE history step that swaps the whole document (size, layer tree, guides,
// selection) and every changed buffer array. The command holds the old arrays, so undo restores
// the exact bytes; the buffer ids never change, so the renderer just re-uploads the replaced
// arrays. The Layers-panel selection (active/selected layers) is UI state and is left as it is on
// undo and redo (image ops never add or remove layers).

import {
  canvasSize,
  crop,
  flipCanvas as flipCanvasOp,
  imageSize,
  revealAll as revealAllOp,
  rotateCanvas as rotateCanvasOp,
  trim,
  type CanvasSizeOptions,
  type CropOptions,
  type FlipCanvasAxis,
  type ImageOpResult,
  type ImageSizeOptions,
  type Pixels,
  type RotateCanvasRotation,
  type TrimOptions,
} from '../../core/document/imageOps';
import type { BufferId, Document, Rect } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppState, type AppStore } from '../store';
import { commit } from './history';
import { updateBuffers } from './layers';
import { isQuickMask, isQuickMaskState } from './selection';

export const CROP_LABEL = 'Crop';
export const IMAGE_SIZE_LABEL = 'Image Size';
export const CANVAS_SIZE_LABEL = 'Canvas Size';
export const ROTATE_CANVAS_LABEL = 'Rotate Canvas';
export const FLIP_CANVAS_LABEL = 'Flip Canvas';
export const TRIM_LABEL = 'Trim';
export const REVEAL_ALL_LABEL = 'Reveal All';

function activeDoc(store: AppStore): Document | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  return documents[activeDocumentId]?.doc ?? null;
}

/**
 * Records `result` (computed from the active document `before`) as one undoable step labelled
 * `label`. Returns false when no document is open or `before` is no longer the active document.
 */
export function commitImageOp(
  label: string,
  before: Document,
  result: ImageOpResult,
  store: AppStore = getAppStore(),
): boolean {
  if (activeDoc(store) !== before) return false;
  const bufferStore = store.getState().bufferStore;
  const added = result.buffers;
  const removed = new Map<BufferId, Pixels>();
  for (const id of added.keys()) {
    const old = bufferStore.get(id);
    if (old) removed.set(id, old);
  }
  const after = result.doc;
  let bytes = 0;
  for (const pixels of removed.values()) bytes += pixels.byteLength;
  for (const pixels of added.values()) bytes += pixels.byteLength;
  bytes += after.selection?.alpha.byteLength ?? 0;
  const keepLayerSelection = (doc: Document, target: Document): Document => ({
    ...target,
    activeLayerId: doc.activeLayerId,
    selectedLayerIds: doc.selectedLayerIds,
  });
  const command: Command = {
    label,
    bytes,
    apply(doc) {
      if (added.size > 0) updateBuffers(store, added, []);
      return keepLayerSelection(doc, after);
    },
    revert(doc) {
      if (removed.size > 0) updateBuffers(store, removed, []);
      return keepLayerSelection(doc, before);
    },
  };
  return commit(command, store);
}

/** True when the active document can be cropped (open, not in Quick Mask). */
export function canCrop(store: AppStore = getAppStore()): boolean {
  return activeDoc(store) !== null && !isQuickMask(store);
}

/**
 * Crops the active document to `rect` (document px, snapped and clipped to the canvas) as one
 * `Crop` step. Returns false, recording nothing, without a document, in Quick Mask, for a
 * rectangle that misses the canvas, or when nothing would change (the whole canvas with no
 * pixels to cut).
 */
export function cropDocument(
  rect: Rect,
  options: CropOptions,
  store: AppStore = getAppStore(),
): boolean {
  const doc = activeDoc(store);
  if (!doc || !canCrop(store)) return false;
  let result: ImageOpResult;
  try {
    result = crop(doc, store.getState().bufferStore, rect, options);
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  const next = result.doc;
  const unchanged =
    next.width === doc.width &&
    next.height === doc.height &&
    result.buffers.size === 0 &&
    JSON.stringify(next.layers) === JSON.stringify(doc.layers);
  if (unchanged) return false;
  return commitImageOp(CROP_LABEL, doc, result, store);
}

/** Menu state: image-wide operations need an open document outside Quick Mask. */
export function canChangeImageSize(state: AppState): boolean {
  return state.activeDocumentId !== null && !isQuickMaskState(state);
}

function sameGuides(before: Document, after: Document): boolean {
  return (
    before.guides.length === after.guides.length &&
    before.guides.every((guide, index) => {
      const other = after.guides[index];
      return (
        other !== undefined &&
        guide.id === other.id &&
        guide.axis === other.axis &&
        guide.position === other.position
      );
    })
  );
}

function sameSelection(before: Document, after: Document): boolean {
  const a = before.selection;
  const b = after.selection;
  if (a === null || b === null) return a === b;
  if (
    a.width !== b.width ||
    a.height !== b.height ||
    a.bounds.x !== b.bounds.x ||
    a.bounds.y !== b.bounds.y ||
    a.bounds.width !== b.bounds.width ||
    a.bounds.height !== b.bounds.height ||
    a.alpha.length !== b.alpha.length
  ) {
    return false;
  }
  for (let i = 0; i < a.alpha.length; i++) if (a.alpha[i] !== b.alpha[i]) return false;
  return true;
}

/** Runs `op` on the active document; a RangeError (invalid input) records nothing. */
function runImageOp(label: string, op: (doc: Document) => ImageOpResult, store: AppStore): boolean {
  const doc = activeDoc(store);
  if (!doc || !canChangeImageSize(store.getState())) return false;
  let result: ImageOpResult;
  try {
    result = op(doc);
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  const next = result.doc;
  const unchanged =
    next.width === doc.width &&
    next.height === doc.height &&
    next.ppi === doc.ppi &&
    result.buffers.size === 0 &&
    sameGuides(doc, next) &&
    sameSelection(doc, next) &&
    JSON.stringify(next.layers) === JSON.stringify(doc.layers);
  if (unchanged) return false;
  return commitImageOp(label, doc, result, store);
}

/**
 * Image > Image Size as one `Image Size` step: resamples the active document to
 * `options.width` × `options.height` (or only sets the PPI with `resample: false`). Returns
 * false, recording nothing, without a document, in Quick Mask, for invalid options or when
 * nothing would change.
 */
export function resizeImage(options: ImageSizeOptions, store: AppStore = getAppStore()): boolean {
  return runImageOp(
    IMAGE_SIZE_LABEL,
    (doc) => imageSize(doc, store.getState().bufferStore, options),
    store,
  );
}

/**
 * Image > Canvas Size as one `Canvas Size` step (see `canvasSize` for the anchor and extension
 * rules). Returns false, recording nothing, without a document, in Quick Mask, for an invalid
 * size or when the size does not change.
 */
export function resizeCanvas(options: CanvasSizeOptions, store: AppStore = getAppStore()): boolean {
  return runImageOp(
    CANVAS_SIZE_LABEL,
    (doc) => canvasSize(doc, store.getState().bufferStore, options),
    store,
  );
}

/**
 * Image > Rotate Canvas as one `Rotate Canvas` step: an exact quarter/half turn of every pixel
 * buffer, mask, selection, layer offset and guide. Returns false without a document or in Quick
 * Mask; invalid data from the core operation records nothing.
 */
export function rotateCanvas(
  rotation: RotateCanvasRotation,
  store: AppStore = getAppStore(),
): boolean {
  return runImageOp(
    ROTATE_CANVAS_LABEL,
    (doc) => rotateCanvasOp(doc, store.getState().bufferStore, rotation),
    store,
  );
}

/** Image > Flip Canvas Horizontal / Vertical as one exact, undoable `Flip Canvas` step. */
export function flipCanvas(axis: FlipCanvasAxis, store: AppStore = getAppStore()): boolean {
  return runImageOp(
    FLIP_CANVAS_LABEL,
    (doc) => flipCanvasOp(doc, store.getState().bufferStore, axis),
    store,
  );
}

/**
 * Image > Trim… as one `Trim` step. Nothing is recorded when the flattened composite has no
 * removable uniform border (or when the whole canvas is uniform).
 */
export function trimDocument(options: TrimOptions, store: AppStore = getAppStore()): boolean {
  return runImageOp(TRIM_LABEL, (doc) => trim(doc, store.getState().bufferStore, options), store);
}

/**
 * Image > Reveal All as one `Reveal All` step. Nothing is recorded when every pixel layer already
 * lies inside the canvas.
 */
export function revealAll(store: AppStore = getAppStore()): boolean {
  return runImageOp(
    REVEAL_ALL_LABEL,
    (doc) => revealAllOp(doc, store.getState().bufferStore),
    store,
  );
}
