// Layers-panel actions on the active document.
//
// Selection (`activeLayerId`, `selectedLayerIds`) is UI state kept in the document: changing it
// is not an undo step and does not mark the document dirty. Visibility, lock and rename are
// undoable commands recorded through `commit`, one history step each.

import { findLayer, setActiveLayer, setSelectedLayers, updateLayer } from '../../core/document/ops';
import type { Document, Layer, LayerId } from '../../core/document/types';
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
