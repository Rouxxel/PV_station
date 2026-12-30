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
  hasRetainedPixelSources,
  type CanvasSizeOptions,
  type CropOptions,
  type FlipCanvasAxis,
  type ImageOpResult,
  type ImageSizeOptions,
  type Pixels,
  type RotateCanvasRotation,
  type TrimOptions,
} from '../../core/document/imageOps';
import {
  calculateImageOp,
  type ImageOperation,
  type ImageOpRequest,
  type ImageOpResponse,
} from '../../core/document/imageOpRequest';
import { flatten } from '../../core/document/tree';
import {
  copyForWorker,
  copyWorkerBuffers,
  runWorkerTask,
  transferBuffers,
} from '../../core/workerTask';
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
): Promise<boolean> {
  return runImageOp(CROP_LABEL, { kind: 'crop', rect, options }, store);
}

/** Menu state: image-wide operations need an open document outside Quick Mask. */
export function canChangeImageSize(state: AppState): boolean {
  return state.activeDocumentId !== null && !isQuickMaskState(state);
}

interface PendingImageOps {
  controller: AbortController;
  tail: Promise<boolean>;
}

const pendingImageOps = new WeakMap<AppStore, PendingImageOps>();

function runImageOp(label: string, operation: ImageOperation, store: AppStore): Promise<boolean> {
  const previous = pendingImageOps.get(store);
  const pending = previous && !previous.controller.signal.aborted ? previous : undefined;
  const controller = pending?.controller ?? new AbortController();
  const run = () =>
    controller.signal.aborted ? false : executeImageOp(label, operation, store, controller);
  const task = pending ? pending.tail.then(run) : Promise.resolve(run());
  const entry = { controller, tail: task };
  pendingImageOps.set(store, entry);
  return task.finally(() => {
    if (pendingImageOps.get(store) === entry) pendingImageOps.delete(store);
  });
}

/** Runs the CPU operation on coherent snapshot copies and drops a stale result. */
async function executeImageOp(
  label: string,
  operation: ImageOperation,
  store: AppStore,
  job: AbortController,
): Promise<boolean> {
  const state = store.getState();
  const doc = activeDoc(store);
  if (!doc || !canChangeImageSize(state)) return false;
  const transformsLayers =
    operation.kind === 'rotate' ||
    operation.kind === 'flip' ||
    (operation.kind === 'resize-image' &&
      operation.options.resample &&
      (operation.options.width !== doc.width || operation.options.height !== doc.height));
  if (transformsLayers && hasRetainedPixelSources(doc)) return false;
  const buffers = new Map<BufferId, Pixels>();
  // Image operations can read the displayed pixels and masks. The original photo stays in storage.
  const capture = (id: BufferId) => {
    const pixels = state.bufferStore.get(id);
    if (pixels) buffers.set(id, pixels);
  };
  for (const layer of flatten(doc.layers)) {
    if (layer.kind === 'pixel') capture(layer.buffer);
    if (layer.mask) capture(layer.mask.buffer);
  }

  const inputBytes = [...buffers.values()].reduce((total, pixels) => total + pixels.byteLength, 0);
  const inputPixels = doc.width * doc.height;
  const size =
    operation.kind === 'resize-image' || operation.kind === 'resize-canvas'
      ? operation.options
      : doc;
  const outputPixels = size.width * size.height;
  // Keep tiny operations and metadata-only changes immediate.
  const metadataOnly = operation.kind === 'resize-image' && !operation.options.resample;
  const bounded =
    inputPixels <= 16_384 &&
    outputPixels <= 16_384 &&
    inputBytes * Math.max(1, outputPixels / inputPixels) <= 256 * 1024;
  if (typeof Worker === 'undefined' || bounded || metadataOnly) {
    const result = calculateImageOp({ operation, doc, buffers });
    return result !== null && commitImageOp(label, doc, result, store);
  }
  const stillCurrent = () =>
    activeDoc(store) === doc &&
    canChangeImageSize(store.getState()) &&
    [...buffers].every(([id, pixels]) => store.getState().bufferStore.get(id) === pixels);
  const unsubscribe = store.subscribe(() => {
    if (!stillCurrent()) job.abort();
  });
  try {
    const owned = await copyWorkerBuffers(buffers, job.signal);
    const selection = doc.selection
      ? { ...doc.selection, alpha: await copyForWorker(doc.selection.alpha, job.signal) }
      : null;
    job.signal.throwIfAborted();
    const arrays = [...owned.values()];
    if (selection) arrays.push(selection.alpha);
    const request: ImageOpRequest = { operation, doc: { ...doc, selection }, buffers: owned };
    const worker = new Worker(new URL('../../core/document/imageOps.worker.ts', import.meta.url), {
      type: 'module',
    });
    const response = await runWorkerTask<ImageOpRequest, ImageOpResponse>(
      worker,
      request,
      transferBuffers(arrays),
      job.signal,
    );
    if ('error' in response) throw new Error(response.error);
    unsubscribe();
    return (
      !job.signal.aborted &&
      response.result !== null &&
      commitImageOp(label, doc, response.result, store)
    );
  } catch (error) {
    if (!job.signal.aborted) console.warn(label + ' background operation failed', error);
    return false;
  } finally {
    unsubscribe();
  }
}

/**
 * Image > Image Size as one `Image Size` step: resamples the active document to
 * `options.width` × `options.height` (or only sets the PPI with `resample: false`). Returns
 * false, recording nothing, without a document, in Quick Mask, for invalid options or when
 * nothing would change.
 */
export function resizeImage(
  options: ImageSizeOptions,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  return runImageOp(IMAGE_SIZE_LABEL, { kind: 'resize-image', options }, store);
}

/** Image > Canvas Size with the requested anchor and extension. */
export function resizeCanvas(
  options: CanvasSizeOptions,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  return runImageOp(CANVAS_SIZE_LABEL, { kind: 'resize-canvas', options }, store);
}

/** Image > Rotate Canvas as one undoable exact turn. */
export function rotateCanvas(
  rotation: RotateCanvasRotation,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  return runImageOp(ROTATE_CANVAS_LABEL, { kind: 'rotate', rotation }, store);
}

/** Image > Flip Canvas as one undoable operation. */
export function flipCanvas(
  axis: FlipCanvasAxis,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  return runImageOp(FLIP_CANVAS_LABEL, { kind: 'flip', axis }, store);
}

/** Image > Trim removes a uniform border from the flattened composite. */
export function trimDocument(
  options: TrimOptions,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  return runImageOp(TRIM_LABEL, { kind: 'trim', options }, store);
}

/** Image > Reveal All expands the canvas to show every pixel layer. */
export function revealAll(store: AppStore = getAppStore()): Promise<boolean> {
  return runImageOp(REVEAL_ALL_LABEL, { kind: 'reveal-all' }, store);
}
