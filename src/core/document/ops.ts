// Pure, immutable document operations. Inputs are never mutated; unchanged subtrees are shared.

import type { Document, Guide, Layer, LayerId } from './types';

export const MIN_DOCUMENT_SIZE = 1;
export const MAX_DOCUMENT_SIZE = 16384;
export const DEFAULT_PPI = 72;
/** A root-level group is nesting level 1; no group may sit deeper than this level. */
export const MAX_GROUP_DEPTH = 10;

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-';
const ID_LENGTH = 21;

/** Returns a nanoid-style random id (21 URL-safe characters, ~126 bits of entropy). */
export function createId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ID_LENGTH));
  let id = '';
  for (const byte of bytes) {
    // 64-character alphabet: the low 6 bits map uniformly.
    id += ID_ALPHABET[byte & 63];
  }
  return id;
}

export interface CreateDocumentOptions {
  name: string;
  width: number;
  height: number;
  ppi?: number;
  id?: string;
}

/** True for a whole-pixel side length from `MIN_DOCUMENT_SIZE` to `MAX_DOCUMENT_SIZE`. */
export function isValidDocumentSize(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_DOCUMENT_SIZE && value <= MAX_DOCUMENT_SIZE;
}

/** Creates an empty document (no layers, no selection, no guides). */
export function createDocument(options: CreateDocumentOptions): Document {
  const { name, width, height, ppi = DEFAULT_PPI, id = createId() } = options;
  if (!isValidDocumentSize(width) || !isValidDocumentSize(height)) {
    throw new RangeError(
      `Document size must be an integer from ${MIN_DOCUMENT_SIZE} to ${MAX_DOCUMENT_SIZE} px, got ${width}x${height}`,
    );
  }
  if (!Number.isFinite(ppi) || ppi <= 0) {
    throw new RangeError(`Document ppi must be a positive number, got ${ppi}`);
  }
  return {
    id,
    name,
    width,
    height,
    ppi,
    layers: [],
    activeLayerId: null,
    selectedLayerIds: [],
    selection: null,
    guides: [],
    guidesLocked: false,
    colorSpace: 'srgb-8',
  };
}

/** Finds a layer anywhere in the tree by id. */
export function findLayer(layers: readonly Layer[], id: LayerId): Layer | undefined {
  for (const layer of layers) {
    if (layer.id === id) return layer;
    if (layer.kind === 'group') {
      const found = findLayer(layer.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

function requireLayer(doc: Document, id: LayerId): void {
  if (!findLayer(doc.layers, id)) {
    throw new Error(`Layer not found: ${id}`);
  }
}

/**
 * Fields a caller may change on a layer of a given kind. Identity (`id`), `kind` and tree
 * structure (`children`) are changed only by dedicated tree operations.
 */
type PatchFor<L extends Layer> = Partial<Omit<L, 'id' | 'kind' | 'children'>>;
export type LayerPatch = {
  [K in Layer['kind']]: PatchFor<Extract<Layer, { kind: K }>>;
}[Layer['kind']];

const FORBIDDEN_PATCH_KEYS = ['id', 'kind', 'children'] as const;

function mapLayerById(
  layers: Layer[],
  id: LayerId,
  update: (layer: Layer) => Layer,
): Layer[] | undefined {
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    let replacement: Layer | undefined;
    if (layer.id === id) {
      replacement = update(layer);
    } else if (layer.kind === 'group') {
      const children = mapLayerById(layer.children, id, update);
      if (children) replacement = { ...layer, children };
    }
    if (replacement) {
      const next = layers.slice();
      next[i] = replacement;
      return next;
    }
  }
  return undefined;
}

/** Returns a document where the layer `id` has `patch` applied. Throws if the layer is missing. */
export function updateLayer(doc: Document, id: LayerId, patch: LayerPatch): Document {
  for (const key of FORBIDDEN_PATCH_KEYS) {
    if (key in patch) {
      throw new Error(`updateLayer cannot change '${key}'`);
    }
  }
  const layers = mapLayerById(doc.layers, id, (layer) => ({ ...layer, ...patch }) as Layer);
  if (!layers) {
    throw new Error(`Layer not found: ${id}`);
  }
  return { ...doc, layers };
}

/** Makes `id` the active layer and the only selected layer; `null` clears both. */
export function setActiveLayer(doc: Document, id: LayerId | null): Document {
  if (id === null) {
    return { ...doc, activeLayerId: null, selectedLayerIds: [] };
  }
  requireLayer(doc, id);
  return { ...doc, activeLayerId: id, selectedLayerIds: [id] };
}

/**
 * Sets the Layers-panel multi-selection (duplicates removed, order kept). The active layer is
 * `activeId` when given, otherwise the current active layer if it stays selected, otherwise the
 * last id in `ids`. An empty list clears the active layer too.
 */
export function setSelectedLayers(
  doc: Document,
  ids: readonly LayerId[],
  activeId?: LayerId,
): Document {
  const selectedLayerIds = [...new Set(ids)];
  for (const id of selectedLayerIds) requireLayer(doc, id);
  if (activeId !== undefined && !selectedLayerIds.includes(activeId)) {
    throw new Error(`Active layer ${activeId} must be one of the selected layers`);
  }
  let activeLayerId: LayerId | null;
  if (activeId !== undefined) {
    activeLayerId = activeId;
  } else if (doc.activeLayerId !== null && selectedLayerIds.includes(doc.activeLayerId)) {
    activeLayerId = doc.activeLayerId;
  } else {
    activeLayerId = selectedLayerIds.at(-1) ?? null;
  }
  return { ...doc, activeLayerId, selectedLayerIds };
}

function requireFinitePosition(position: number): void {
  if (!Number.isFinite(position)) {
    throw new RangeError(`Guide position must be a finite number, got ${position}`);
  }
}

function requireGuideIndex(doc: Document, id: string): number {
  const index = doc.guides.findIndex((guide) => guide.id === id);
  if (index < 0) {
    throw new Error(`Guide not found: ${id}`);
  }
  return index;
}

/** Appends a guide. `id` defaults to a fresh generated id; a duplicate id throws. */
export function addGuide(
  doc: Document,
  axis: Guide['axis'],
  position: number,
  id: string = createId(),
): Document {
  requireFinitePosition(position);
  if (doc.guides.some((guide) => guide.id === id)) {
    throw new Error(`Guide id already exists: ${id}`);
  }
  return { ...doc, guides: [...doc.guides, { id, axis, position }] };
}

export function moveGuide(doc: Document, id: string, position: number): Document {
  requireFinitePosition(position);
  const index = requireGuideIndex(doc, id);
  const guides = doc.guides.slice();
  guides[index] = { ...guides[index]!, position };
  return { ...doc, guides };
}

export function removeGuide(doc: Document, id: string): Document {
  requireGuideIndex(doc, id);
  return { ...doc, guides: doc.guides.filter((guide) => guide.id !== id) };
}

export type InvariantErrorCode =
  | 'CLIP_WITHOUT_BASE'
  | 'BOTTOM_CLIPPED'
  | 'GROUP_CLIPPED'
  | 'PASS_THROUGH_ON_NON_GROUP'
  | 'DEPTH_EXCEEDED'
  | 'DUPLICATE_ID'
  | 'BAD_OPACITY'
  | 'BAD_LAYER_SIZE'
  | 'BAD_DOCUMENT_SIZE'
  | 'UNKNOWN_ACTIVE_LAYER'
  | 'UNKNOWN_SELECTED_LAYER';

export interface InvariantError {
  code: InvariantErrorCode;
  /** The offending layer, or `null` for document-level errors. */
  layerId: LayerId | null;
  message: string;
}

/**
 * Checks the document against the model invariants and returns every violation found
 * (an empty list means the document is valid). Errors are reported in tree order.
 */
export function validateInvariants(doc: Document): InvariantError[] {
  const errors: InvariantError[] = [];
  const seenIds = new Set<LayerId>();
  const push = (code: InvariantErrorCode, layerId: LayerId | null, message: string): void => {
    errors.push({ code, layerId, message });
  };

  if (!isValidDocumentSize(doc.width) || !isValidDocumentSize(doc.height)) {
    push('BAD_DOCUMENT_SIZE', null, `Document size ${doc.width}x${doc.height} is out of range`);
  }

  const visit = (siblings: readonly Layer[], groupDepth: number): void => {
    siblings.forEach((layer, index) => {
      if (seenIds.has(layer.id)) {
        push('DUPLICATE_ID', layer.id, `Layer id ${layer.id} is used more than once`);
      }
      seenIds.add(layer.id);

      if (!Number.isFinite(layer.opacity) || layer.opacity < 0 || layer.opacity > 1) {
        push('BAD_OPACITY', layer.id, `Opacity ${layer.opacity} is outside 0..1`);
      }

      if (layer.clipped) {
        if (layer.kind === 'group') {
          push('GROUP_CLIPPED', layer.id, 'Groups cannot be clipped');
        }
        if (index === 0) {
          push('BOTTOM_CLIPPED', layer.id, 'The bottom layer of a parent cannot be clipped');
        } else if (!siblings.slice(0, index).some((below) => !below.clipped)) {
          push('CLIP_WITHOUT_BASE', layer.id, 'Clipped layer has no unclipped sibling below it');
        }
      }

      if (layer.kind !== 'group' && (layer.blendMode as string) === 'pass-through') {
        push('PASS_THROUGH_ON_NON_GROUP', layer.id, 'Pass Through is valid on groups only');
      }

      if (
        layer.kind === 'pixel' &&
        !(
          Number.isInteger(layer.width) &&
          Number.isInteger(layer.height) &&
          layer.width > 0 &&
          layer.height > 0
        )
      ) {
        push('BAD_LAYER_SIZE', layer.id, `Layer size ${layer.width}x${layer.height} is invalid`);
      }

      if (layer.kind === 'group') {
        const depth = groupDepth + 1;
        if (depth > MAX_GROUP_DEPTH) {
          push(
            'DEPTH_EXCEEDED',
            layer.id,
            `Group nesting level ${depth} exceeds the maximum of ${MAX_GROUP_DEPTH}`,
          );
        }
        visit(layer.children, depth);
      }
    });
  };
  visit(doc.layers, 0);

  if (doc.activeLayerId !== null && !seenIds.has(doc.activeLayerId)) {
    push('UNKNOWN_ACTIVE_LAYER', doc.activeLayerId, 'Active layer does not exist');
  }
  for (const id of doc.selectedLayerIds) {
    if (!seenIds.has(id)) {
      push('UNKNOWN_SELECTED_LAYER', id, 'Selected layer does not exist');
    }
  }

  return errors;
}
