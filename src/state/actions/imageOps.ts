// Undoable whole-document image operations on the active document (Crop now; Image Size,
// Canvas Size, Rotate, Flip, Trim and Reveal All add their entry points here).
//
// Every operation is computed by the pure `core/document/imageOps.ts` and recorded through
// `commitImageOp`: ONE history step that swaps the whole document (size, layer tree, guides,
// selection) and every changed buffer array. The command holds the old arrays, so undo restores
// the exact bytes; the buffer ids never change, so the renderer just re-uploads the replaced
// arrays. The Layers-panel selection (active/selected layers) is UI state and is left as it is on
// undo and redo (image ops never add or remove layers).

import {
  crop,
  type CropOptions,
  type ImageOpResult,
  type Pixels,
} from '../../core/document/imageOps';
import type { BufferId, Document, Rect } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';
import { updateBuffers } from './layers';
import { isQuickMask } from './selection';

export const CROP_LABEL = 'Crop';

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
