// Clipping-mask operations on the active document.
//
// Clipping is a layer property, not a tree move: the clipped layer binds visually to the nearest
// unclipped sibling below it at the same tree level. `tree.ts` owns the orphan invariant when that
// base is later moved or deleted; these commands only flip a valid layer's `clipped` flag, one
// undoable step per create/release.

import { findLayer, updateLayer } from '../../core/document/ops';
import { parentOf } from '../../core/document/tree';
import type { Document, Layer, LayerId } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';
import { refuse } from './layers';

function activeDoc(store: AppStore): Document | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  return documents[activeDocumentId]?.doc ?? null;
}

function requireLayer(doc: Document, layerId: LayerId): Layer {
  const layer = findLayer(doc.layers, layerId);
  if (!layer) throw new Error(`Layer not found: ${layerId}`);
  return layer;
}

/** The nearest unclipped sibling below `layerId` at the same tree level, if one exists. */
export function nearestUnclippedBelow(doc: Document, layerId: LayerId): Layer | undefined {
  const parent = parentOf(doc.layers, layerId);
  if (parent === undefined) return undefined;
  const siblings = parent === null ? doc.layers : parent.children;
  const index = siblings.findIndex((layer) => layer.id === layerId);
  if (index < 0) return undefined;
  for (let below = index - 1; below >= 0; below--) {
    const candidate = siblings[below]!;
    if (!candidate.clipped) return candidate;
  }
  return undefined;
}

/**
 * True when `layerId` (the active layer by default) may become clipped: it is a pixel or
 * adjustment layer, is not clipped already, and has an unclipped sibling below it. Clipped
 * siblings in between are valid chain members, so the scan continues through them to their base.
 */
export function canCreateClippingMask(
  doc: Document,
  layerId: LayerId | null = doc.activeLayerId,
): boolean {
  if (layerId === null) return false;
  const layer = findLayer(doc.layers, layerId);
  return (
    layer !== undefined &&
    layer.kind !== 'group' &&
    !layer.clipped &&
    nearestUnclippedBelow(doc, layerId) !== undefined
  );
}

/** True when `layerId` (the active layer by default) is clipped and can be released. */
export function canReleaseClippingMask(
  doc: Document,
  layerId: LayerId | null = doc.activeLayerId,
): boolean {
  if (layerId === null) return false;
  return findLayer(doc.layers, layerId)?.clipped === true;
}

/** True when the active layer can either create or release a clipping mask. */
export function canToggleClippingMask(doc: Document): boolean {
  return canReleaseClippingMask(doc) || canCreateClippingMask(doc);
}

function setClipped(store: AppStore, layerId: LayerId, clipped: boolean): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const layer = requireLayer(doc, layerId);
  if (layer.locked) return refuse('LAYER LOCKED');
  if (layer.clipped === clipped) return false;
  if (clipped && !canCreateClippingMask(doc, layerId)) return false;

  const command: Command = {
    label: clipped ? 'Create Clipping Mask' : 'Release Clipping Mask',
    apply: (current) => updateLayer(current, layerId, { clipped }),
    revert: (current) => updateLayer(current, layerId, { clipped: !clipped }),
    bytes: 0,
  };
  return commit(command, store);
}

/** Clips the active layer to the nearest unclipped sibling below it (one undo step). */
export function createClippingMask(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc || doc.activeLayerId === null) return false;
  return setClipped(store, doc.activeLayerId, true);
}

/** Releases the active layer's clipping mask (one undo step). */
export function releaseClippingMask(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc || doc.activeLayerId === null) return false;
  return setClipped(store, doc.activeLayerId, false);
}

/** Toggles clipping for `layerId`; used by the Layers-panel Alt-click boundary gesture. */
export function toggleClippingMask(layerId: LayerId, store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const layer = requireLayer(doc, layerId);
  return setClipped(store, layerId, !layer.clipped);
}

/** Toggles the active layer for the Photoshop-style Create/Release menu command and shortcut. */
export function toggleActiveClippingMask(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc || doc.activeLayerId === null) return false;
  return toggleClippingMask(doc.activeLayerId, store);
}
