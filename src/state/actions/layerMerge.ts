// Layer > Merge Down, Merge Visible and Flatten Image on the active document.
//
// The merged pixels come from the CPU reference compositor (`core/compositing/reference.ts`):
// it is deterministic, needs no GL context (unit tests, a hidden canvas) and is the oracle the
// GPU compositor is tested against, so the merged layer reproduces what the canvas showed (to
// 8-bit rounding). The reference does not composite groups, clipping or adjustment layers yet:
// those merges are refused with a notice instead of producing a wrong result.
//
// Each merge is one undoable command (`Merge Down`, `Merge Visible`, `Flatten Image`). The
// command holds the removed layers' buffers (put back on undo) and the new merged buffer, and
// swaps the layer tree and selection as a whole, so undo restores the original layers exactly.

import {
  NotYetSupportedError,
  compositeLayers,
  type CompositeResult,
} from '../../core/compositing/reference';
import { createId, findLayer, setActiveLayer } from '../../core/document/ops';
import { collectBuffers, insertAt, parentOf, removeLayer } from '../../core/document/tree';
import type { BufferId, Document, Layer, LayerId, PixelLayer } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

type Pixels = Uint8ClampedArray | Uint8Array;

/** Why a merge cannot run, for brief feedback (menu items are disabled in these cases too). */
export type MergeNotice =
  | 'LAYER LOCKED'
  | 'LAYER HIDDEN'
  | 'NOT A PIXEL LAYER'
  | 'NO LAYER BELOW'
  | 'NOTHING TO MERGE'
  | 'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET';

const UNSUPPORTED: MergeNotice = 'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET';

const noticeListeners = new Set<(notice: MergeNotice) => void>();

/** Calls `listener` whenever a merge is refused. Returns the unsubscribe function. */
export function subscribeMergeNotices(listener: (notice: MergeNotice) => void): () => void {
  noticeListeners.add(listener);
  return () => noticeListeners.delete(listener);
}

function refuse(notice: MergeNotice): false {
  for (const listener of noticeListeners) listener(notice);
  return false;
}

function activeDoc(store: AppStore): Document | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  return documents[activeDocumentId]?.doc ?? null;
}

/** A layer the reference compositor cannot handle yet (when it is visible). */
function unsupported(layer: Layer): boolean {
  return layer.kind !== 'pixel' || layer.clipped;
}

function siblingsOf(doc: Document, parentId: LayerId | null): readonly Layer[] {
  if (parentId === null) return doc.layers;
  const parent = findLayer(doc.layers, parentId);
  return parent?.kind === 'group' ? parent.children : [];
}

// ------------------------------------------------------------------ blockers

interface MergeDownPair {
  upper: PixelLayer;
  lower: PixelLayer;
  parentId: LayerId | null;
  /** Index of `lower` among its siblings. */
  index: number;
}

/** The active layer and the layer directly below it, or why Merge Down cannot run. */
function mergeDownPair(doc: Document): MergeDownPair | MergeNotice {
  if (doc.activeLayerId === null) return 'NOTHING TO MERGE';
  const upper = findLayer(doc.layers, doc.activeLayerId);
  if (!upper) return 'NOTHING TO MERGE';
  const parentId = parentOf(doc.layers, upper.id)?.id ?? null;
  const siblings = siblingsOf(doc, parentId);
  const index = siblings.findIndex((layer) => layer.id === upper.id) - 1;
  const lower = siblings[index];
  if (!lower) return 'NO LAYER BELOW';
  if (upper.kind !== 'pixel' || lower.kind !== 'pixel') return 'NOT A PIXEL LAYER';
  if (upper.locked || lower.locked) return 'LAYER LOCKED';
  if (!upper.visible || !lower.visible) return 'LAYER HIDDEN';
  if (upper.clipped || lower.clipped) return UNSUPPORTED;
  return { upper, lower, parentId, index };
}

/** Why Merge Down cannot run on `doc`, or null when it can. */
export function mergeDownBlocker(doc: Document): MergeNotice | null {
  const pair = mergeDownPair(doc);
  return typeof pair === 'string' ? pair : null;
}

/** Why Merge Visible cannot run on `doc`, or null when it can. */
export function mergeVisibleBlocker(doc: Document): MergeNotice | null {
  const visible = doc.layers.filter((layer) => layer.visible);
  if (visible.length < 2) return 'NOTHING TO MERGE';
  if (visible.some(unsupported)) return UNSUPPORTED;
  if (visible.some((layer) => layer.locked)) return 'LAYER LOCKED';
  return null;
}

/** Why Flatten Image cannot run on `doc`, or null when it can. Locked layers may be flattened. */
export function flattenBlocker(doc: Document): MergeNotice | null {
  if (doc.layers.length === 0) return 'NOTHING TO MERGE';
  if (doc.layers.some((layer) => layer.visible && unsupported(layer))) return UNSUPPORTED;
  return null;
}

// ------------------------------------------------------------------ command

/** Replaces entries of the buffer store (a new map, so subscribers see the change). */
function updateBuffers(
  store: AppStore,
  add: ReadonlyMap<BufferId, Pixels>,
  remove: Iterable<BufferId>,
): void {
  const next = new Map(store.getState().bufferStore);
  for (const id of remove) next.delete(id);
  for (const [id, pixels] of add) next.set(id, pixels);
  store.setState({ bufferStore: next });
}

/** Buffers referenced by `before` but no longer by `after`, with their pixels. */
function removedBuffers(store: AppStore, before: Document, after: Document): Map<BufferId, Pixels> {
  const kept = new Set(collectBuffers(after.layers));
  const buffers = store.getState().bufferStore;
  const removed = new Map<BufferId, Pixels>();
  for (const id of collectBuffers(before.layers)) {
    const pixels = buffers.get(id);
    if (!kept.has(id) && pixels) removed.set(id, pixels);
  }
  return removed;
}

/**
 * Commits a merge as one step: the tree and selection of `after` replace those of `before` (and
 * back on undo); the merged buffer enters the buffer store and the removed ones leave it.
 */
function commitMerge(
  store: AppStore,
  label: string,
  before: Document,
  after: Document,
  merged: PixelLayer,
  pixels: Uint8ClampedArray,
): boolean {
  const added = new Map<BufferId, Pixels>([[merged.buffer, pixels]]);
  const removed = removedBuffers(store, before, after);
  const structure = (doc: Document, source: Document): Document => ({
    ...doc,
    layers: source.layers,
    activeLayerId: source.activeLayerId,
    selectedLayerIds: source.selectedLayerIds,
  });
  let bytes = pixels.byteLength;
  for (const removedPixels of removed.values()) bytes += removedPixels.byteLength;
  const command: Command = {
    label,
    bytes,
    apply(doc) {
      updateBuffers(store, added, removed.keys());
      return structure(doc, after);
    },
    revert(doc) {
      updateBuffers(store, removed, added.keys());
      return structure(doc, before);
    },
  };
  return commit(command, store);
}

/** Composites `layers` on the document canvas, or null when the reference cannot. */
function composite(
  store: AppStore,
  doc: Document,
  layers: readonly Layer[],
): CompositeResult | null {
  try {
    return compositeLayers(layers, store.getState().bufferStore, doc);
  } catch (error) {
    if (error instanceof NotYetSupportedError) return null;
    throw error;
  }
}

/** A visible, unlocked, normal, fully opaque, unmasked document-sized pixel layer. */
function mergedLayer(id: LayerId, name: string, doc: Document): PixelLayer {
  return {
    id,
    kind: 'pixel',
    name,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: createId(),
    width: doc.width,
    height: doc.height,
    offsetX: 0,
    offsetY: 0,
  };
}

/** Replaces `replaced` in the tree with `layer` (same parent and index) and selects it alone. */
function replaceLayer(doc: Document, replaced: LayerId, layer: Layer): Document {
  const parentId = parentOf(doc.layers, replaced)?.id ?? null;
  const index = siblingsOf(doc, parentId).findIndex((sibling) => sibling.id === replaced);
  const without = removeLayer(doc, replaced);
  return setActiveLayer(insertAt(without, layer, parentId, index), layer.id);
}

// ------------------------------------------------------------------ actions

/**
 * Layer > Merge Down (Ctrl+E): merges the active pixel layer into the pixel layer directly below
 * it (same parent). The result keeps the lower layer's id, name and position, with Normal blend,
 * 100 % opacity and no mask; opacity, blend mode and masks of both layers are baked into its
 * pixels. Refused (with a notice) when either layer is locked, hidden or not a pixel layer, or
 * there is no layer below. The merged layer is document-sized: pixels outside the canvas are
 * dropped.
 */
export function mergeDown(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const pair = mergeDownPair(doc);
  if (typeof pair === 'string') return refuse(pair);
  const result = composite(store, doc, [pair.lower, pair.upper]);
  if (!result) return refuse(UNSUPPORTED);
  const merged = mergedLayer(pair.lower.id, pair.lower.name, doc);
  const after = replaceLayer(removeLayer(doc, pair.upper.id), pair.lower.id, merged);
  return commitMerge(store, 'Merge Down', doc, after, merged, result.toStraightRgba8());
}

/**
 * Layer > Merge Visible: merges every visible top-level layer into one, which takes the place
 * and name of the active layer when it is one of them, else of the topmost visible layer.
 * Hidden layers are kept as they are. Refused when fewer than two layers are visible, a visible
 * layer is locked, or a visible layer is a group, adjustment or clipped layer.
 */
export function mergeVisible(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const blocker = mergeVisibleBlocker(doc);
  if (blocker) return refuse(blocker);
  const visible = doc.layers.filter((layer) => layer.visible);
  const result = composite(store, doc, visible);
  if (!result) return refuse(UNSUPPORTED);
  const target =
    visible.find((layer) => layer.id === doc.activeLayerId) ?? visible[visible.length - 1]!;
  const merged = mergedLayer(target.id, target.name, doc);
  let after = doc;
  for (const layer of visible) {
    if (layer.id !== target.id) after = removeLayer(after, layer.id);
  }
  after = replaceLayer(after, target.id, merged);
  return commitMerge(store, 'Merge Visible', doc, after, merged, result.toStraightRgba8());
}

/** Premultiplied composite → opaque straight RGBA8 over white. */
function overWhite(result: CompositeResult): Uint8ClampedArray {
  const source = result.premultiplied;
  const pixels = new Uint8ClampedArray(source.length);
  for (let i = 0; i < source.length; i += 4) {
    const behind = 1 - source[i + 3]!;
    // Math.round explicitly: Uint8ClampedArray assignment rounds half to even.
    for (let c = 0; c < 3; c++) pixels[i + c] = Math.round((source[i + c]! + behind) * 255);
    pixels[i + 3] = 255;
  }
  return pixels;
}

/**
 * Layer > Flatten Image: composites every visible layer onto white into one opaque layer named
 * `Background`; hidden layers are discarded. Locked layers may be flattened. Refused when there
 * are no layers or a visible layer is a group, adjustment or clipped layer.
 */
export function flattenImage(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const blocker = flattenBlocker(doc);
  if (blocker) return refuse(blocker);
  const result = composite(store, doc, doc.layers);
  if (!result) return refuse(UNSUPPORTED);
  const merged = mergedLayer(createId(), 'Background', doc);
  const after: Document = {
    ...doc,
    layers: [merged],
    activeLayerId: merged.id,
    selectedLayerIds: [merged.id],
  };
  return commitMerge(store, 'Flatten Image', doc, after, merged, overWhite(result));
}
