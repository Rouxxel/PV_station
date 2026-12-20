// Undoable whole-document image operations on the active document (Crop, Image Size and
// Canvas Size; Rotate, Flip, Trim and Reveal All add their entry points here).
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
  imageSize,
  type CanvasSizeOptions,
  type CropOptions,
  type ImageOpResult,
  type ImageSizeOptions,
  type Pixels,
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

/** Menu state: Image Size / Canvas Size need an open document outside Quick Mask. */
export function canChangeImageSize(state: AppState): boolean {
  return state.activeDocumentId !== null && !isQuickMaskState(state);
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
