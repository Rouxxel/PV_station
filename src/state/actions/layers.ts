// Layers-panel actions on the active document.
//
// Selection (`activeLayerId`, `selectedLayerIds`) is UI state kept in the document: changing it
// is not an undo step and does not mark the document dirty. Visibility, lock, rename, opacity,
// blend mode and every structural edit (new, duplicate, delete, move) are undoable commands
// recorded through `commit`, one history step each. Opacity and blend changes can be previewed
// live (no history) and are then committed once per gesture.

import {
  createId,
  findLayer,
  setActiveLayer,
  setSelectedLayers,
  updateLayer,
  type LayerPatch,
} from '../../core/document/ops';
import {
  collectBuffers,
  flatten,
  insertAt,
  moveLayer,
  parentOf,
  removeLayer,
  TreeError,
} from '../../core/document/tree';
import type {
  BufferId,
  Document,
  GroupBlendMode,
  Layer,
  LayerId,
  PixelLayer,
} from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

/** A layer as the panel shows it: one row, top of the panel first. */
export interface LayerRowInfo {
  layer: Layer;
  /** Number of groups containing the layer (0 at the root). */
  depth: number;
}

/**
 * The panel rows, top to bottom: the topmost layer first, a group directly above its children,
 * and the children of collapsed groups left out.
 */
export function layerRows(layers: readonly Layer[]): LayerRowInfo[] {
  const rows: LayerRowInfo[] = [];
  const visit = (siblings: readonly Layer[], depth: number): void => {
    for (let index = siblings.length - 1; index >= 0; index--) {
      const layer = siblings[index]!;
      rows.push({ layer, depth });
      if (layer.kind === 'group' && !layer.collapsed) visit(layer.children, depth + 1);
    }
  };
  visit(layers, 0);
  return rows;
}

function activeDoc(store: AppStore): [string, Document] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry.doc] : null;
}

/** Replaces the active document's selection without recording history or marking it dirty. */
function applySelection(store: AppStore, update: (doc: Document) => Document): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [id, doc] = active;
  const next = update(doc);
  if (next === doc) return false;
  const { documents } = store.getState();
  const entry = documents[id]!;
  store.setState({ documents: { ...documents, [id]: { ...entry, doc: next } } });
  return true;
}

function sameIds(a: readonly LayerId[], b: readonly LayerId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Makes `layerId` the active and only selected layer. Returns false when nothing changed. */
export function selectLayer(layerId: LayerId, store: AppStore = getAppStore()): boolean {
  return applySelection(store, (doc) => {
    if (doc.activeLayerId === layerId && sameIds(doc.selectedLayerIds, [layerId])) return doc;
    return setActiveLayer(doc, layerId);
  });
}

/**
 * Ctrl/Cmd-click: adds an unselected layer to the selection and makes it active, or removes a
 * selected one. The last selected layer stays selected.
 */
export function toggleSelect(layerId: LayerId, store: AppStore = getAppStore()): boolean {
  return applySelection(store, (doc) => {
    const selected = doc.selectedLayerIds;
    if (!selected.includes(layerId)) {
      return setSelectedLayers(doc, [...selected, layerId], layerId);
    }
    if (selected.length <= 1) return doc;
    return setSelectedLayers(
      doc,
      selected.filter((id) => id !== layerId),
    );
  });
}

/**
 * Shift-click: selects every panel row from the active layer (the anchor, which stays active)
 * to `layerId`, inclusive. Without an active layer it selects `layerId` alone.
 */
export function rangeSelect(layerId: LayerId, store: AppStore = getAppStore()): boolean {
  return applySelection(store, (doc) => {
    const ids = layerRows(doc.layers).map((row) => row.layer.id);
    const target = ids.indexOf(layerId);
    if (target < 0) throw new Error(`Layer not found: ${layerId}`);
    const anchor = doc.activeLayerId === null ? -1 : ids.indexOf(doc.activeLayerId);
    if (anchor < 0) return setActiveLayer(doc, layerId);
    const range = ids.slice(Math.min(anchor, target), Math.max(anchor, target) + 1);
    if (sameIds(doc.selectedLayerIds, range)) return doc;
    return setSelectedLayers(doc, range, doc.activeLayerId!);
  });
}

/**
 * Moves the active layer one panel row up (`-1`) or down (`+1`) and selects it alone. With no
 * active layer it picks the top row. Returns false at either end or without layers.
 */
export function stepActiveLayer(delta: -1 | 1, store: AppStore = getAppStore()): boolean {
  return applySelection(store, (doc) => {
    const ids = layerRows(doc.layers).map((row) => row.layer.id);
    if (ids.length === 0) return doc;
    const current = doc.activeLayerId === null ? -1 : ids.indexOf(doc.activeLayerId);
    const next = current < 0 ? 0 : current + delta;
    if (next < 0 || next >= ids.length) return doc;
    const id = ids[next]!;
    if (doc.activeLayerId === id && sameIds(doc.selectedLayerIds, [id])) return doc;
    return setActiveLayer(doc, id);
  });
}

/** Commits a one-layer property change as an undo step; a no-op change records nothing. */
function commitLayerPatch<K extends 'visible' | 'locked' | 'name'>(
  store: AppStore,
  layerId: LayerId,
  key: K,
  value: Layer[K],
  label: string,
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const layer = findLayer(active[1].layers, layerId);
  if (!layer) throw new Error(`Layer not found: ${layerId}`);
  const previous = layer[key];
  if (previous === value) return false;
  const command: Command = {
    label,
    apply: (doc) => updateLayer(doc, layerId, { [key]: value }),
    revert: (doc) => updateLayer(doc, layerId, { [key]: previous }),
    bytes: 0,
  };
  return commit(command, store);
}

/** Shows or hides a layer (undo labels `Show Layer` / `Hide Layer`). */
export function setVisible(
  layerId: LayerId,
  visible: boolean,
  store: AppStore = getAppStore(),
): boolean {
  return commitLayerPatch(
    store,
    layerId,
    'visible',
    visible,
    visible ? 'Show Layer' : 'Hide Layer',
  );
}

/** Locks or unlocks a layer (undo labels `Lock Layer` / `Unlock Layer`). */
export function setLocked(
  layerId: LayerId,
  locked: boolean,
  store: AppStore = getAppStore(),
): boolean {
  return commitLayerPatch(store, layerId, 'locked', locked, locked ? 'Lock Layer' : 'Unlock Layer');
}

/** Normalises a typed layer name: trimmed, or null when nothing is left (rejected). */
export function normalizeLayerName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Renames a layer (undo label `Rename Layer`). Surrounding whitespace is trimmed; an empty name is
 * rejected and an unchanged one records nothing. Returns true when the name changed.
 */
export function renameLayer(
  layerId: LayerId,
  name: string,
  store: AppStore = getAppStore(),
): boolean {
  const normalized = normalizeLayerName(name);
  if (normalized === null) return false;
  return commitLayerPatch(store, layerId, 'name', normalized, 'Rename Layer');
}

// ------------------------------------------------------------------ refusal notices

/** Why a merge cannot run (menu items are disabled in these cases too). */
export type MergeNotice =
  | 'LAYER LOCKED'
  | 'LAYER HIDDEN'
  | 'NOT A PIXEL LAYER'
  | 'NO LAYER BELOW'
  | 'NOTHING TO MERGE'
  | 'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET';

/** Why a layer edit (merges included) was refused, for brief panel feedback (`LAYER LOCKED`). */
export type LayerNotice = MergeNotice | 'CANNOT DELETE THE LAST LAYER' | 'GROUP NESTING LIMIT';

const noticeListeners = new Set<(notice: LayerNotice) => void>();

/** Calls `listener` whenever a layer edit is refused. Returns the unsubscribe function. */
export function subscribeLayerNotices(listener: (notice: LayerNotice) => void): () => void {
  noticeListeners.add(listener);
  return () => noticeListeners.delete(listener);
}

/** Tells the notice subscribers why a layer edit was refused; returns false for the caller. */
export function refuse(notice: LayerNotice): false {
  for (const listener of noticeListeners) listener(notice);
  return false;
}

// ------------------------------------------------------------------ structural commands

export type Pixels = Uint8ClampedArray | Uint8Array;

/** The selected layers without those inside a selected group, bottom -> top in tree order. */
export function topSelectedLayers(doc: Document): Layer[] {
  const selected = new Set(doc.selectedLayerIds);
  if (selected.size === 0 && doc.activeLayerId !== null) selected.add(doc.activeLayerId);
  const result: Layer[] = [];
  const visit = (siblings: readonly Layer[]): void => {
    for (const layer of siblings) {
      if (selected.has(layer.id)) result.push(layer);
      else if (layer.kind === 'group') visit(layer.children);
    }
  };
  visit(doc.layers);
  // Tree order is bottom -> top within each parent; sort by panel position across parents.
  const order = flatten(doc.layers).map((layer) => layer.id);
  return result.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

/** Resolve the selection, or an explicit row target without first changing the selection. */
export function layerCommandTargets(doc: Document, layerId?: LayerId): Layer[] {
  if (layerId === undefined) return topSelectedLayers(doc);
  const layer = findLayer(doc.layers, layerId);
  return layer ? [layer] : [];
}

/** True when any selected layer (the active one when nothing is selected) is locked. */
export function selectionHasLocked(doc: Document): boolean {
  const ids = doc.selectedLayerIds.length > 0 ? doc.selectedLayerIds : [doc.activeLayerId];
  return ids.some((id) => id !== null && findLayer(doc.layers, id)?.locked === true);
}

/** Replaces entries of the buffer store (a new map, so subscribers see the change). */
export function updateBuffers(
  store: AppStore,
  add: ReadonlyMap<BufferId, Pixels>,
  remove: Iterable<BufferId>,
): void {
  const next = new Map(store.getState().bufferStore);
  for (const id of remove) next.delete(id);
  for (const [id, pixels] of add) next.set(id, pixels);
  store.setState({ bufferStore: next });
}

/**
 * Commits a tree change as one step: the layer tree and selection of `after` replace those of
 * `before` (and back on undo). `added` buffers enter the buffer store on apply and leave it on
 * revert; `removed` buffers do the opposite. The command keeps the arrays, so an undone layer's
 * pixels survive as long as its history step. Its history size is the removed buffers' bytes,
 * plus the added ones' with `countAdded` (pixels computed for the step, such as a merge result).
 */
export function commitStructure(
  store: AppStore,
  label: string,
  before: Document,
  after: Document,
  buffers: {
    added?: ReadonlyMap<BufferId, Pixels>;
    removed?: ReadonlyMap<BufferId, Pixels>;
    countAdded?: boolean;
  },
): boolean {
  const added = buffers.added ?? new Map<BufferId, Pixels>();
  const removed = buffers.removed ?? new Map<BufferId, Pixels>();
  const structure = (doc: Document, source: Document): Document => ({
    ...doc,
    layers: source.layers,
    activeLayerId: source.activeLayerId,
    selectedLayerIds: source.selectedLayerIds,
  });
  let bytes = 0;
  for (const pixels of removed.values()) bytes += pixels.byteLength;
  if (buffers.countAdded) for (const pixels of added.values()) bytes += pixels.byteLength;
  const command: Command = {
    label,
    bytes,
    apply(doc) {
      if (added.size > 0 || removed.size > 0) updateBuffers(store, added, removed.keys());
      return structure(doc, after);
    },
    revert(doc) {
      if (added.size > 0 || removed.size > 0) updateBuffers(store, removed, added.keys());
      return structure(doc, before);
    },
  };
  return commit(command, store);
}

/** Buffers referenced by `before` but no longer by `after`, with their pixels. */
export function removedBuffers(
  store: AppStore,
  before: Document,
  after: Document,
): Map<BufferId, Pixels> {
  const kept = new Set(collectBuffers(after.layers));
  const buffers = store.getState().bufferStore;
  const removed = new Map<BufferId, Pixels>();
  for (const id of collectBuffers(before.layers)) {
    const pixels = buffers.get(id);
    if (!kept.has(id) && pixels) removed.set(id, pixels);
  }
  return removed;
}

const LAYER_NAME_PATTERN = /^Layer (\d+)$/;

/** Next free `Layer N`: one above the highest N in the document. */
export function nextLayerName(layers: readonly Layer[]): string {
  let highest = 0;
  for (const layer of flatten(layers)) {
    const match = LAYER_NAME_PATTERN.exec(layer.name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Layer ${highest + 1}`;
}

/** Where a new layer goes: directly above the active layer, else at the top of the root. */
function slotAbove(doc: Document, id: LayerId | null): { parentId: LayerId | null; index: number } {
  if (id !== null) {
    const parent = parentOf(doc.layers, id);
    if (parent !== undefined) {
      const siblings = parent === null ? doc.layers : parent.children;
      return {
        parentId: parent?.id ?? null,
        index: siblings.findIndex((layer) => layer.id === id) + 1,
      };
    }
  }
  return { parentId: null, index: doc.layers.length };
}

/**
 * Layer > New > Layer: adds a transparent document-sized pixel layer named `Layer N` directly
 * above the active layer and makes it active (undo label `New Layer`).
 */
export function addLayer(store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const layer: PixelLayer = {
    id: createId(),
    kind: 'pixel',
    name: nextLayerName(doc.layers),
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
  const { parentId, index } = slotAbove(doc, doc.activeLayerId);
  const after = setActiveLayer(insertAt(doc, layer, parentId, index), layer.id);
  const pixels = new Uint8ClampedArray(doc.width * doc.height * 4);
  return commitStructure(store, 'New Layer', doc, after, {
    added: new Map([[layer.buffer, pixels]]),
  });
}

/** Deep copy with fresh layer ids and fresh copies of every referenced buffer. */
function cloneLayer(
  layer: Layer,
  buffers: ReadonlyMap<BufferId, Pixels>,
  added: Map<BufferId, Pixels>,
): Layer {
  const copyBuffer = (id: BufferId): BufferId => {
    const pixels = buffers.get(id);
    if (!pixels) throw new Error(`Buffer ${id} is not in the buffer store`);
    const copy = createId();
    added.set(copy, pixels.slice());
    return copy;
  };
  const mask = layer.mask ? { ...layer.mask, buffer: copyBuffer(layer.mask.buffer) } : null;
  if (layer.kind === 'pixel') {
    const copy = { ...layer, id: createId(), mask, buffer: copyBuffer(layer.buffer) };
    if (layer.framing) {
      copy.framing = {
        ...layer.framing,
        source: { ...layer.framing.source, buffer: copyBuffer(layer.framing.source.buffer) },
        crop: { ...layer.framing.crop },
      };
    }
    return copy;
  }
  if (layer.kind === 'group') {
    const children = layer.children.map((child) => cloneLayer(child, buffers, added));
    return { ...layer, id: createId(), mask, children };
  }
  return { ...layer, id: createId(), mask };
}

/**
 * Layer > Duplicate Layers: copies every selected layer (with its subtree, buffers and mask)
 * directly above its original, named `<name> copy`, and selects the copies (undo label
 * `Duplicate Layers`). Locked layers may be duplicated.
 */
export function duplicateLayers(store: AppStore = getAppStore(), layerId?: LayerId): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const originals = layerCommandTargets(doc, layerId);
  if (originals.length === 0) return false;
  const buffers = store.getState().bufferStore;
  const added = new Map<BufferId, Pixels>();
  let next = doc;
  const copies: LayerId[] = [];
  let activeCopy: LayerId | undefined;
  for (const original of originals) {
    const copy = { ...cloneLayer(original, buffers, added), name: `${original.name} copy` };
    const { parentId, index } = slotAbove(next, original.id);
    next = insertAt(next, copy, parentId, index);
    copies.push(copy.id);
    if (original.id === doc.activeLayerId) activeCopy = copy.id;
  }
  const after = setSelectedLayers(next, copies, activeCopy ?? copies.at(-1));
  return commitStructure(store, 'Duplicate Layers', doc, after, { added });
}

/**
 * Layer > Delete Layers: removes the selected layers (undo label `Delete Layers`). Refused when
 * a selected layer is locked or when no layer would remain.
 */
export function deleteLayers(store: AppStore = getAppStore(), layerId?: LayerId): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const targets = layerCommandTargets(doc, layerId);
  if (targets.length === 0) return false;
  if (targets.some((layer) => layer.locked)) return refuse('LAYER LOCKED');
  const after = targets.reduce((next, layer) => removeLayer(next, layer.id), doc);
  if (after.layers.length === 0) return refuse('CANNOT DELETE THE LAST LAYER');
  return commitStructure(store, 'Delete Layers', doc, after, {
    removed: removedBuffers(store, doc, after),
  });
}

/** Ids of the layer tree with their nesting, to tell whether a move changed anything. */
function treeSignature(layers: readonly Layer[]): string {
  return layers
    .map((layer) =>
      layer.kind === 'group' ? `${layer.id}(${treeSignature(layer.children)})` : layer.id,
    )
    .join(',');
}

/** The children of `parentId` (the root layers for null). */
export function siblingsOf(doc: Document, parentId: LayerId | null): readonly Layer[] {
  if (parentId === null) return doc.layers;
  const parent = findLayer(doc.layers, parentId);
  return parent?.kind === 'group' ? parent.children : [];
}

/** The selected layers to move, or null (with a notice) when one of them is locked. */
function movableSelection(doc: Document): Layer[] | null {
  const layers = topSelectedLayers(doc);
  if (layers.some((layer) => layer.locked)) {
    refuse('LAYER LOCKED');
    return null;
  }
  return layers;
}

function commitMove(store: AppStore, doc: Document, after: Document): boolean {
  if (treeSignature(after.layers) === treeSignature(doc.layers)) return false;
  return commitStructure(store, 'Move Layers', doc, after, {});
}

/** True when `id` is `ancestorId` or lies inside it. */
function isWithin(layers: readonly Layer[], id: LayerId, ancestorId: LayerId): boolean {
  let current: LayerId | null = id;
  while (current !== null) {
    if (current === ancestorId) return true;
    current = parentOf(layers, current)?.id ?? null;
  }
  return false;
}

export type DropPosition = 'above' | 'below' | 'inside';

/**
 * Drag & drop: moves the selected layers (keeping their order) directly above or below
 * `targetId`, among the target's siblings, or — with `inside` on a group target — at the top of
 * that group (undo label `Move Layers`). Returns false when nothing moved, the target is one of
 * the moved layers (or inside one), or a moved layer is locked. Moves that would nest a group
 * deeper than the maximum are refused with the standard panel notice.
 */
export function reorderLayer(
  targetId: LayerId,
  position: DropPosition,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const targetLayer = findLayer(doc.layers, targetId);
  if (!targetLayer) throw new Error(`Layer not found: ${targetId}`);
  const moving = movableSelection(doc);
  if (!moving || moving.length === 0) return false;
  if (moving.some((layer) => isWithin(doc.layers, targetId, layer.id))) return false;
  if (position === 'inside' && targetLayer.kind !== 'group') return false;
  const parentId = position === 'inside' ? targetId : (parentOf(doc.layers, targetId)?.id ?? null);
  // Above: insert top -> bottom, each directly above the target; below or inside: bottom -> top.
  // Either way the moved layers keep their relative order, ending at the group's top for inside.
  const sequence = position === 'above' ? [...moving].reverse() : moving;
  let next = doc;
  try {
    for (const layer of sequence) {
      const remaining = siblingsOf(next, parentId).filter((sibling) => sibling.id !== layer.id);
      const target = remaining.findIndex((sibling) => sibling.id === targetId);
      const index =
        position === 'inside' ? remaining.length : position === 'above' ? target + 1 : target;
      next = moveLayer(next, layer.id, parentId, index);
    }
  } catch (error) {
    if (error instanceof TreeError) {
      return error.code === 'DEPTH_EXCEEDED' ? refuse('GROUP NESTING LIMIT') : false;
    }
    throw error;
  }
  return commitMove(store, doc, next);
}

export type ArrangeDirection = 'forward' | 'backward' | 'front' | 'back';

/** New bottom -> top order of one sibling list for an arrange command. */
function arrangeOrder(
  ids: readonly LayerId[],
  moving: ReadonlySet<LayerId>,
  direction: ArrangeDirection,
): LayerId[] {
  const order = [...ids];
  const swap = (i: number, j: number) => {
    [order[i], order[j]] = [order[j]!, order[i]!];
  };
  if (direction === 'front' || direction === 'back') {
    const moved = order.filter((id) => moving.has(id));
    const rest = order.filter((id) => !moving.has(id));
    return direction === 'front' ? [...rest, ...moved] : [...moved, ...rest];
  }
  if (direction === 'forward') {
    for (let i = order.length - 2; i >= 0; i--) {
      if (moving.has(order[i]!) && !moving.has(order[i + 1]!)) swap(i, i + 1);
    }
  } else {
    for (let i = 1; i < order.length; i++) {
      if (moving.has(order[i]!) && !moving.has(order[i - 1]!)) swap(i, i - 1);
    }
  }
  return order;
}

/**
 * Layer > Arrange: moves the selected layers one step up (`forward`) or down (`backward`), or to
 * the top (`front`) or bottom (`back`) of their own sibling list (undo label `Move Layers`).
 */
export function arrangeLayers(
  direction: ArrangeDirection,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const moving = movableSelection(doc);
  if (!moving || moving.length === 0) return false;
  const movingIds = new Set(moving.map((layer) => layer.id));
  const parents = [...new Set(moving.map((layer) => parentOf(doc.layers, layer.id)?.id ?? null))];
  let next = doc;
  for (const parentId of parents) {
    const ids = siblingsOf(next, parentId).map((layer) => layer.id);
    arrangeOrder(ids, movingIds, direction).forEach((id, index) => {
      next = moveLayer(next, id, parentId, index);
    });
  }
  return commitMove(store, doc, next);
}

// ------------------------------------------------------------------ opacity and blend mode

type LiveKey = 'opacity' | 'blendMode';
type LiveValue = number | GroupBlendMode;

/** A live (uncommitted) opacity or blend preview and the values it replaced. */
interface LivePreview {
  docId: string;
  key: LiveKey;
  originals: Map<LayerId, LiveValue>;
  value: LiveValue;
}

const previews = new WeakMap<AppStore, LivePreview>();

/** The layers an opacity/blend change applies to: the selection, else the active layer. */
function liveTargets(doc: Document, key: LiveKey, value: LiveValue): Layer[] {
  const ids = doc.selectedLayerIds.length > 0 ? doc.selectedLayerIds : [doc.activeLayerId];
  const layers = ids
    .map((id) => (id === null ? undefined : findLayer(doc.layers, id)))
    .filter((layer): layer is Layer => layer !== undefined);
  // Pass Through exists on groups only.
  if (key === 'blendMode' && value === 'pass-through') {
    return layers.filter((layer) => layer.kind === 'group');
  }
  return layers;
}

function patchLive(doc: Document, id: LayerId, key: LiveKey, value: LiveValue): Document {
  return updateLayer(doc, id, { [key]: value } as LayerPatch);
}

/** The preview for `key` on this document, if it is still current (else it is dropped). */
function currentPreview(store: AppStore, docId: string, doc: Document, key: LiveKey) {
  const preview = previews.get(store);
  if (!preview) return null;
  const valid =
    preview.docId === docId &&
    preview.key === key &&
    [...preview.originals.keys()].every((id) => findLayer(doc.layers, id)?.[key] === preview.value);
  if (!valid) previews.delete(store);
  return valid ? preview : null;
}

function normalizeLive(key: LiveKey, value: LiveValue): LiveValue {
  if (key !== 'opacity') return value;
  const opacity = Number(value);
  if (!Number.isFinite(opacity)) throw new RangeError(`Opacity must be finite, got ${value}`);
  return Math.min(1, Math.max(0, opacity));
}

/** Applies a live value to the targets without history; the first call records the originals. */
function previewLive(store: AppStore, key: LiveKey, raw: LiveValue): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const value = normalizeLive(key, raw);
  const targets = liveTargets(doc, key, value);
  if (targets.length === 0) return false;
  if (targets.some((layer) => layer.locked)) return refuse('LAYER LOCKED');
  let preview = currentPreview(store, docId, doc, key);
  if (!preview || targets.some((layer) => !preview!.originals.has(layer.id))) {
    preview = {
      docId,
      key,
      originals: new Map(targets.map((layer) => [layer.id, layer[key] as LiveValue])),
      value,
    };
  }
  const ids = [...preview.originals.keys()];
  preview.value = value;
  previews.set(store, preview);
  return applySelection(store, (current) =>
    ids.reduce((next, id) => {
      const layer = findLayer(next.layers, id)!;
      return layer[key] === value ? next : patchLive(next, id, key, value);
    }, current),
  );
}

/** Commits a value as one history step, from the values before any live preview. */
function commitLive(store: AppStore, key: LiveKey, raw: LiveValue, label: string): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const value = normalizeLive(key, raw);
  const preview = currentPreview(store, docId, doc, key);
  previews.delete(store);
  const targets = liveTargets(doc, key, value);
  if (targets.some((layer) => layer.locked)) return refuse('LAYER LOCKED');
  const originals =
    preview?.originals ??
    new Map(targets.map((layer) => [layer.id, layer[key] as LiveValue] as const));
  const changed = [...originals].filter(([, original]) => original !== value);
  if (changed.length === 0) return false;
  const command: Command = {
    label,
    bytes: 0,
    apply: (current) => changed.reduce((next, [id]) => patchLive(next, id, key, value), current),
    revert: (current) =>
      changed.reduce((next, [id, original]) => patchLive(next, id, key, original), current),
  };
  return commit(command, store);
}

/**
 * Shows an opacity (0..1) on the selected layers while a fader is dragged, without history.
 * The next `setOpacity` commits the whole drag as one step. Refused on locked layers.
 */
export function previewOpacity(opacity: number, store: AppStore = getAppStore()): boolean {
  return previewLive(store, 'opacity', opacity);
}

/** Sets the selected layers' opacity (0..1) as one history step (undo label `Opacity`). */
export function setOpacity(opacity: number, store: AppStore = getAppStore()): boolean {
  return commitLive(store, 'opacity', opacity, 'Opacity');
}

/** Shows a blend mode on the selected layers while it is hovered in the list, without history. */
export function previewBlendMode(mode: GroupBlendMode, store: AppStore = getAppStore()): boolean {
  return previewLive(store, 'blendMode', mode);
}

/**
 * Sets the selected layers' blend mode as one history step (undo label `Blend Mode`). Pass
 * Through applies to the selected groups only.
 */
export function setBlendMode(mode: GroupBlendMode, store: AppStore = getAppStore()): boolean {
  return commitLive(store, 'blendMode', mode, 'Blend Mode');
}

/** Drops a live opacity/blend preview, restoring the values it replaced. */
export function cancelLayerPreview(store: AppStore = getAppStore()): boolean {
  const preview = previews.get(store);
  previews.delete(store);
  const active = activeDoc(store);
  if (!preview || !active || preview.docId !== active[0]) return false;
  return applySelection(store, (doc) => {
    let next = doc;
    for (const [id, original] of preview.originals) {
      const layer = findLayer(next.layers, id);
      if (layer && layer[preview.key] === preview.value && layer[preview.key] !== original) {
        next = patchLive(next, id, preview.key, original);
      }
    }
    return next;
  });
}
