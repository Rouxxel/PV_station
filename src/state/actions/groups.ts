// Group operations on the active document.
//
// Grouping, ungrouping and creating a group are structural edits: each is one undoable command
// through `commitStructure`, with no pixel buffers copied or dropped. Collapse state is part of
// the saved document tree, so expanding or collapsing a group is a small undoable command too.

import {
  createId,
  findLayer,
  MAX_GROUP_DEPTH,
  setActiveLayer,
  setSelectedLayers,
  updateLayer,
} from '../../core/document/ops';
import { flatten, insertAt, parentOf, removeLayer, TreeError } from '../../core/document/tree';
import type { Document, GroupLayer, Layer, LayerId } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';
import { commitStructure, layerCommandTargets, refuse } from './layers';

function activeDoc(store: AppStore): Document | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  return documents[activeDocumentId]?.doc ?? null;
}

const GROUP_NAME_PATTERN = /^Group (\d+)$/;

/** Next free `Group N`: one above the highest N anywhere in the layer tree. */
export function nextGroupName(layers: readonly Layer[]): string {
  let highest = 0;
  for (const layer of flatten(layers)) {
    const match = GROUP_NAME_PATTERN.exec(layer.name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Group ${highest + 1}`;
}

function groupLayer(name: string): GroupLayer {
  return {
    id: createId(),
    kind: 'group',
    name,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'pass-through',
    children: [],
    collapsed: false,
  };
}

/** Where a new group goes: directly above the active layer, else at the top of the root. */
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

function slotOf(
  layers: readonly Layer[],
  id: LayerId,
): { parentId: LayerId | null; siblings: readonly Layer[]; index: number } {
  const parent = parentOf(layers, id);
  if (parent === undefined) throw new Error(`Layer not found: ${id}`);
  const siblings = parent === null ? layers : parent.children;
  const index = siblings.findIndex((layer) => layer.id === id);
  return { parentId: parent?.id ?? null, siblings, index };
}

function depthFailure(error: unknown): false {
  if (error instanceof TreeError && error.code === 'DEPTH_EXCEEDED') {
    return refuse('GROUP NESTING LIMIT');
  }
  throw error;
}

/**
 * Layer > New > Group: adds an empty Pass Through group directly above the active layer and
 * makes it active (undo label `New Group`). At the nesting limit the edit is refused with the
 * standard panel notice.
 */
export function addGroup(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const group = groupLayer(nextGroupName(doc.layers));
  const { parentId, index } = slotAbove(doc, doc.activeLayerId);
  try {
    const after = setActiveLayer(insertAt(doc, group, parentId, index), group.id);
    return commitStructure(store, 'New Group', doc, after, {});
  } catch (error) {
    return depthFailure(error);
  }
}

/**
 * Layer > Group Layers: moves the selected layers, preserving their bottom -> top order, into a
 * new Pass Through group at the topmost selected layer's position and selects the group (undo
 * label `Group Layers`). Locked layers and nesting beyond the depth limit are refused.
 */
export function groupLayers(store: AppStore = getAppStore(), layerId?: LayerId): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const targets = layerCommandTargets(doc, layerId);
  if (targets.length === 0) return false;
  if (targets.some((layer) => layer.locked)) return refuse('LAYER LOCKED');

  return commitGroup(store, doc, targets, targets.at(-1)!.id);
}

/** Non-group rows which can be wrapped with the dragged layer at the target's position. */
export function layerPairDropTargets(
  layers: readonly Layer[],
  sourceId: LayerId,
): ReadonlySet<LayerId> {
  const targets = new Set<LayerId>();
  const source = findLayer(layers, sourceId);
  if (!source || source.locked) return targets;
  for (let parent = parentOf(layers, sourceId); parent; parent = parentOf(layers, parent.id)) {
    if (parent.locked) return targets;
  }

  const groupHeight = (layer: Layer): number =>
    layer.kind === 'group'
      ? 1 + layer.children.reduce((height, child) => Math.max(height, groupHeight(child)), 0)
      : 0;
  const maxTargetDepth = MAX_GROUP_DEPTH - 1 - groupHeight(source);
  const visit = (siblings: readonly Layer[], depth: number) => {
    if (depth > maxTargetDepth) return;
    for (const layer of siblings) {
      if (layer.id === sourceId || layer.locked) continue;
      if (layer.kind === 'group') visit(layer.children, depth + 1);
      else targets.add(layer.id);
    }
  };
  visit(layers, 0);
  return targets;
}

/** Wraps both layers at the drop target in one undoable Group Layers command. */
export function groupLayerPair(sourceId: LayerId, targetId: LayerId): boolean {
  const store = getAppStore();
  const doc = activeDoc(store);
  if (!doc || !layerPairDropTargets(doc.layers, sourceId).has(targetId)) return false;
  const targets = flatten(doc.layers).filter(
    (layer) => layer.id === sourceId || layer.id === targetId,
  );
  return commitGroup(store, doc, targets, targetId);
}

function commitGroup(
  store: AppStore,
  doc: Document,
  targets: readonly Layer[],
  anchorId: LayerId,
): boolean {
  const selectedIds = new Set(targets.map((layer) => layer.id));
  const slot = slotOf(doc.layers, anchorId);
  // Keep the anchor's position after removing any selected siblings below it.
  const removedBelow = slot.siblings
    .slice(0, slot.index)
    .filter((layer) => selectedIds.has(layer.id)).length;
  const insertionIndex = slot.index - removedBelow;

  let next = doc;
  for (const layer of targets) next = removeLayer(next, layer.id);

  const group = groupLayer(nextGroupName(doc.layers));
  try {
    next = insertAt(next, group, slot.parentId, insertionIndex);
    // Insert the children one at a time rather than pre-filling the group: insertion normalises
    // clipping against the group-local sibling list, so a clipping chain cut by the operation is
    // released exactly as it is for every other structural edit.
    targets.forEach((layer, index) => {
      next = insertAt(next, layer, group.id, index);
    });
    const after = setActiveLayer(next, group.id);
    return commitStructure(store, 'Group Layers', doc, after, {});
  } catch (error) {
    return depthFailure(error);
  }
}

/**
 * Layer > Ungroup Layers: dissolves every selected group, moving its children into the group's
 * position in the parent and selecting those children (undo label `Ungroup Layers`). Non-group
 * selections are ignored; locked groups are refused.
 */
export function ungroupLayers(store: AppStore = getAppStore(), layerId?: LayerId): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const targets = layerCommandTargets(doc, layerId);
  const groups = targets.filter((layer): layer is GroupLayer => layer.kind === 'group');
  if (groups.length === 0) return false;
  if (targets.some((layer) => layer.locked)) return refuse('LAYER LOCKED');

  let next = doc;
  const childSelection: LayerId[] = [];
  try {
    for (const selected of groups) {
      const current = findLayer(next.layers, selected.id);
      if (!current || current.kind !== 'group') throw new Error(`Layer not found: ${selected.id}`);
      const slot = slotOf(next.layers, current.id);
      const children = current.children;
      next = removeLayer(next, current.id);
      children.forEach((child, index) => {
        next = insertAt(next, child, slot.parentId, slot.index + index);
      });
      childSelection.push(...children.map((child) => child.id));
    }
  } catch (error) {
    return depthFailure(error);
  }

  const after =
    childSelection.length > 0
      ? setSelectedLayers(next, childSelection, childSelection.at(-1))
      : next;
  return commitStructure(store, 'Ungroup Layers', doc, after, {});
}

/** Expands or collapses a group row (undo labels `Expand Group` / `Collapse Group`). */
export function setGroupCollapsed(
  layerId: LayerId,
  collapsed: boolean,
  store: AppStore = getAppStore(),
): boolean {
  const doc = activeDoc(store);
  if (!doc) return false;
  const layer = findLayer(doc.layers, layerId);
  if (!layer || layer.kind !== 'group') throw new Error(`Group not found: ${layerId}`);
  if (layer.collapsed === collapsed) return false;
  const command: Command = {
    label: collapsed ? 'Collapse Group' : 'Expand Group',
    apply: (current) => updateLayer(current, layerId, { collapsed }),
    revert: (current) => updateLayer(current, layerId, { collapsed: !collapsed }),
    bytes: 0,
  };
  return commit(command, store);
}
