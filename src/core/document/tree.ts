// Pure, immutable layer-tree helpers. Inputs are never mutated; unchanged subtrees are shared.
//
// Conventions:
// - Sibling arrays are ordered bottom -> top (index 0 = bottom), as in the document model.
// - A layer's depth is the number of groups that contain it (root-level layers have depth 0).
// - Structural edits release clipping like Photoshop: when a clipping base leaves its sibling
//   list, the clipped layers directly above it are unclipped, and any layer left clipped with no
//   unclipped sibling below it is unclipped too.

import { findLayer, MAX_GROUP_DEPTH } from './ops';
import type { BufferId, Document, GroupLayer, Layer, LayerId } from './types';

export { findLayer };

export type TreeErrorCode =
  | 'LAYER_NOT_FOUND'
  | 'NOT_A_GROUP'
  | 'MOVE_INTO_SELF'
  | 'DEPTH_EXCEEDED'
  | 'DUPLICATE_ID'
  | 'INDEX_OUT_OF_RANGE';

/** Thrown by tree edits that cannot produce a valid document. */
export class TreeError extends Error {
  readonly code: TreeErrorCode;

  constructor(code: TreeErrorCode, message: string) {
    super(message);
    this.name = 'TreeError';
    this.code = code;
  }
}

interface Location {
  parent: GroupLayer | null;
  siblings: readonly Layer[];
  index: number;
  path: number[];
  depth: number;
}

function locate(
  layers: readonly Layer[],
  id: LayerId,
  parent: GroupLayer | null = null,
  path: number[] = [],
): Location | undefined {
  for (let index = 0; index < layers.length; index++) {
    const layer = layers[index]!;
    const layerPath = [...path, index];
    if (layer.id === id) {
      return { parent, siblings: layers, index, path: layerPath, depth: path.length };
    }
    if (layer.kind === 'group') {
      const found = locate(layer.children, id, layer, layerPath);
      if (found) return found;
    }
  }
  return undefined;
}

function requireLocation(layers: readonly Layer[], id: LayerId): Location {
  const location = locate(layers, id);
  if (!location) throw new TreeError('LAYER_NOT_FOUND', `Layer not found: ${id}`);
  return location;
}

/** Index path from the root to the layer (e.g. `[2, 0]` = first child of the third root layer). */
export function pathOf(layers: readonly Layer[], id: LayerId): number[] | undefined {
  return locate(layers, id)?.path;
}

/** The group containing the layer, `null` for a root-level layer, `undefined` if not found. */
export function parentOf(layers: readonly Layer[], id: LayerId): GroupLayer | null | undefined {
  return locate(layers, id)?.parent;
}

/** Number of groups containing the layer (0 at the root), `undefined` if not found. */
export function depthOf(layers: readonly Layer[], id: LayerId): number | undefined {
  return locate(layers, id)?.depth;
}

/**
 * Every layer in depth-first order, bottom -> top: a group's children (recursively) come
 * before the group itself, matching the Layers panel read from bottom to top.
 */
export function flatten(layers: readonly Layer[]): Layer[] {
  const result: Layer[] = [];
  const visit = (siblings: readonly Layer[]): void => {
    for (const layer of siblings) {
      if (layer.kind === 'group') visit(layer.children);
      result.push(layer);
    }
  };
  visit(layers);
  return result;
}

/** The base a clipped layer is clipped to (nearest unclipped sibling below), else `undefined`. */
export function clipBaseOf(layers: readonly Layer[], id: LayerId): Layer | undefined {
  const location = locate(layers, id);
  if (!location || !location.siblings[location.index]!.clipped) return undefined;
  for (let index = location.index - 1; index >= 0; index--) {
    const below = location.siblings[index]!;
    if (!below.clipped) return below;
  }
  return undefined;
}

/** The clipped layers resting on `baseId`, bottom -> top (empty if it is not a clipping base). */
export function clippedAbove(layers: readonly Layer[], baseId: LayerId): Layer[] {
  const location = locate(layers, baseId);
  if (!location || location.siblings[location.index]!.clipped) return [];
  const result: Layer[] = [];
  for (let index = location.index + 1; index < location.siblings.length; index++) {
    const above = location.siblings[index]!;
    if (!above.clipped) break;
    result.push(above);
  }
  return result;
}

/** Every buffer referenced by the tree, including photo sources, unique, in tree order. */
export function collectBuffers(layers: readonly Layer[]): BufferId[] {
  const buffers = new Set<BufferId>();
  const visit = (siblings: readonly Layer[]): void => {
    for (const layer of siblings) {
      if (layer.kind === 'pixel') {
        buffers.add(layer.buffer);
        if (layer.framing) buffers.add(layer.framing.source.buffer);
      }
      if (layer.mask) buffers.add(layer.mask.buffer);
      if (layer.kind === 'group') visit(layer.children);
    }
  };
  visit(layers);
  return [...buffers];
}

/** Levels of group nesting inside a subtree: 0 for a non-group, 1 for a group without groups. */
function groupHeight(layer: Layer): number {
  if (layer.kind !== 'group') return 0;
  return 1 + Math.max(0, ...layer.children.map(groupHeight));
}

function collectIds(layer: Layer, into: Set<LayerId>): Set<LayerId> {
  into.add(layer.id);
  if (layer.kind === 'group') for (const child of layer.children) collectIds(child, into);
  return into;
}

function unclip(layer: Layer): Layer {
  return { ...layer, clipped: false };
}

/** Unclips groups and clipped layers with no unclipped sibling below. Returns the input if valid. */
function normalizeClipping(siblings: readonly Layer[]): Layer[] {
  let changed = false;
  let hasBase = false;
  const result = siblings.map((layer) => {
    if (layer.clipped && (layer.kind === 'group' || !hasBase)) {
      changed = true;
      hasBase = true;
      return unclip(layer);
    }
    if (!layer.clipped) hasBase = true;
    return layer;
  });
  return changed ? result : (siblings as Layer[]);
}

/** Removes `siblings[index]`, releasing the layers clipped to it when it is a clipping base. */
function removeFromSiblings(siblings: readonly Layer[], index: number): Layer[] {
  const result = siblings.slice();
  if (!result[index]!.clipped) {
    for (let above = index + 1; above < result.length && result[above]!.clipped; above++) {
      result[above] = unclip(result[above]!);
    }
  }
  result.splice(index, 1);
  return result;
}

/** Replaces the children of `parentId` (`null` = root) with `update(children)`. */
function updateChildren(
  layers: readonly Layer[],
  parentId: LayerId | null,
  update: (children: readonly Layer[]) => Layer[],
): Layer[] {
  if (parentId === null) return update(layers);
  const visit = (siblings: readonly Layer[]): Layer[] | undefined => {
    for (let index = 0; index < siblings.length; index++) {
      const layer = siblings[index]!;
      if (layer.kind !== 'group') continue;
      const children = layer.id === parentId ? update(layer.children) : visit(layer.children);
      if (children) {
        const next = siblings.slice();
        next[index] = { ...layer, children };
        return next;
      }
    }
    return undefined;
  };
  const result = visit(layers);
  if (!result) throw new TreeError('LAYER_NOT_FOUND', `Layer not found: ${parentId}`);
  return result;
}

/** Resolves an insertion parent: its children and its group nesting level (root = 0). */
function requireParent(
  layers: readonly Layer[],
  parentId: LayerId | null,
): { children: readonly Layer[]; level: number } {
  if (parentId === null) return { children: layers, level: 0 };
  const location = requireLocation(layers, parentId);
  const parent = location.siblings[location.index]!;
  if (parent.kind !== 'group') {
    throw new TreeError('NOT_A_GROUP', `Layer ${parentId} is not a group`);
  }
  return { children: parent.children, level: location.depth + 1 };
}

function requireIndex(index: number, length: number): void {
  if (!Number.isInteger(index) || index < 0 || index > length) {
    throw new TreeError('INDEX_OUT_OF_RANGE', `Index ${index} is outside 0..${length}`);
  }
}

function requireDepth(layer: Layer, parentLevel: number): void {
  const deepest = parentLevel + groupHeight(layer);
  if (deepest > MAX_GROUP_DEPTH) {
    throw new TreeError(
      'DEPTH_EXCEEDED',
      `Group nesting level ${deepest} would exceed the maximum of ${MAX_GROUP_DEPTH}`,
    );
  }
}

/**
 * Inserts `layer` (with its subtree) as child `index` of `parentId` (`null` = root), where
 * `index` is its position in the resulting children (0 = bottom). A clipped layer inserted
 * without an unclipped sibling below it is unclipped.
 */
export function insertAt(
  doc: Document,
  layer: Layer,
  parentId: LayerId | null,
  index: number,
): Document {
  const { children, level } = requireParent(doc.layers, parentId);
  requireIndex(index, children.length);
  requireDepth(layer, level);
  for (const id of collectIds(layer, new Set())) {
    if (findLayer(doc.layers, id)) {
      throw new TreeError('DUPLICATE_ID', `Layer id already exists: ${id}`);
    }
  }
  const layers = updateChildren(doc.layers, parentId, (siblings) => {
    const next = siblings.slice();
    next.splice(index, 0, layer);
    return normalizeClipping(next);
  });
  return { ...doc, layers };
}

/**
 * Removes a layer (and its subtree). Layers clipped to it are unclipped. Removed ids leave the
 * selection; if the active layer is removed, the last remaining selected layer becomes active,
 * otherwise the neighbour below it (else above, else its parent) becomes the only selection.
 */
export function removeLayer(doc: Document, id: LayerId): Document {
  const location = requireLocation(doc.layers, id);
  const removedIds = collectIds(location.siblings[location.index]!, new Set());
  const parentId = location.parent?.id ?? null;
  let remainingSiblings: Layer[] = [];
  const layers = updateChildren(doc.layers, parentId, (siblings) => {
    remainingSiblings = normalizeClipping(removeFromSiblings(siblings, location.index));
    return remainingSiblings;
  });

  const keptSelection = doc.selectedLayerIds.filter((selected) => !removedIds.has(selected));
  let selectedLayerIds =
    keptSelection.length === doc.selectedLayerIds.length ? doc.selectedLayerIds : keptSelection;
  let activeLayerId = doc.activeLayerId;
  if (activeLayerId !== null && removedIds.has(activeLayerId)) {
    if (selectedLayerIds.length > 0) {
      activeLayerId = selectedLayerIds.at(-1)!;
    } else {
      const neighbour =
        remainingSiblings[location.index - 1] ??
        remainingSiblings[location.index] ??
        location.parent;
      activeLayerId = neighbour?.id ?? null;
      selectedLayerIds = activeLayerId === null ? [] : [activeLayerId];
    }
  }
  return { ...doc, layers, activeLayerId, selectedLayerIds };
}

/**
 * Moves a layer (with its subtree) to child `index` of `targetParentId` (`null` = root), where
 * `index` is its position in the target's resulting children. Moving a clipping base away
 * releases the layers clipped to it; a clipped layer that lands with no unclipped sibling below
 * it is unclipped. Throws when moving a group into itself or a descendant, or deeper than the
 * nesting limit. Moving a layer to where it already is returns `doc` unchanged.
 */
export function moveLayer(
  doc: Document,
  id: LayerId,
  targetParentId: LayerId | null,
  index: number,
): Document {
  const source = requireLocation(doc.layers, id);
  const layer = source.siblings[source.index]!;
  const sourceParentId = source.parent?.id ?? null;
  if (targetParentId !== null && collectIds(layer, new Set()).has(targetParentId)) {
    throw new TreeError('MOVE_INTO_SELF', `Cannot move layer ${id} into itself or a descendant`);
  }
  const target = requireParent(doc.layers, targetParentId);
  const sameParent = sourceParentId === targetParentId;
  requireIndex(index, sameParent ? target.children.length - 1 : target.children.length);
  if (sameParent && index === source.index) return doc;
  requireDepth(layer, target.level);

  let layers = updateChildren(doc.layers, sourceParentId, (siblings) => {
    const remaining = removeFromSiblings(siblings, source.index);
    return sameParent ? remaining : normalizeClipping(remaining);
  });
  layers = updateChildren(layers, targetParentId, (siblings) => {
    const next = siblings.slice();
    next.splice(index, 0, layer);
    return normalizeClipping(next);
  });
  return { ...doc, layers };
}
