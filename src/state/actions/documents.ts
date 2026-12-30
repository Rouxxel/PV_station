// Document lifecycle actions: open/close/activate tabs, dirty flag and file path.

import { createDocument, createId } from '../../core/document/ops';
import { collectBuffers, insertAt } from '../../core/document/tree';
import type { BufferId, Document, Layer, PixelLayer } from '../../core/document/types';
import { HistoryStack } from '../../core/history/history';
import { createEmptyTimeline, type VideoPreset } from '../../core/video/presets';
import type { Timeline } from '../../core/video/timeline';
import { getAppStore, type AppStore, type DocumentEntry } from '../store';
import { commit } from './history';

export type DocumentBackground = 'white' | 'black' | 'transparent';

export interface NewDocumentParams {
  name?: string;
  width: number;
  height: number;
  ppi?: number;
  background: DocumentBackground;
}

const UNTITLED_PATTERN = /^Untitled-(\d+)$/;

/** Next free "Untitled-N", one above the highest N among the open documents. */
export function nextUntitledName(store: AppStore = getAppStore()): string {
  let highest = 0;
  for (const entry of Object.values(store.getState().documents)) {
    const match = UNTITLED_PATTERN.exec(entry.doc.name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Untitled-${highest + 1}`;
}

function backgroundBuffer(
  width: number,
  height: number,
  background: DocumentBackground,
): Uint8ClampedArray {
  const buffer = new Uint8ClampedArray(width * height * 4);
  if (background === 'transparent') return buffer;
  const value = background === 'white' ? 255 : 0;
  for (let i = 0; i < buffer.length; i += 4) {
    buffer[i] = value;
    buffer[i + 1] = value;
    buffer[i + 2] = value;
    buffer[i + 3] = 255;
  }
  return buffer;
}

/** Adds a document holding one document-sized pixel layer, makes it active, returns its id. */
function openSingleLayerDocument(
  store: AppStore,
  options: { name: string; width: number; height: number; ppi?: number; timeline?: Timeline },
  layerName: string,
  pixels: Uint8ClampedArray,
): string {
  const { name, width, height, ppi, timeline } = options;
  const empty = createDocument({ name, width, height, ...(ppi === undefined ? {} : { ppi }) });

  const layer: PixelLayer = {
    id: createId(),
    kind: 'pixel',
    name: layerName,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: createId(),
    width,
    height,
    offsetX: 0,
    offsetY: 0,
  };
  const doc = {
    ...insertAt(empty, layer, null, 0),
    ...(timeline === undefined ? {} : { timeline }),
    activeLayerId: layer.id,
    selectedLayerIds: [layer.id],
  };

  const entry: DocumentEntry = { doc, history: new HistoryStack(), dirty: false, filePath: null };
  const state = store.getState();
  state.bufferStore.set(layer.buffer, pixels);
  store.historyBudget.register(doc.id, entry.history);
  store.historyBudget.setActive(doc.id);
  store.setState({
    documents: { ...state.documents, [doc.id]: entry },
    documentOrder: [...state.documentOrder, doc.id],
    activeDocumentId: doc.id,
  });
  return doc.id;
}

/**
 * Opens a new document with one document-sized pixel layer named "Background" (filled, or fully
 * transparent), makes it the active tab and registers its history with the shared budget.
 * Returns the new document id. Throws `RangeError` for an invalid size or ppi.
 */
export function newDocument(params: NewDocumentParams, store: AppStore = getAppStore()): string {
  const { width, height, ppi, background } = params;
  const name = params.name ?? nextUntitledName(store);
  return openSingleLayerDocument(
    store,
    { name, width, height, ...(ppi === undefined ? {} : { ppi }) },
    'Background',
    backgroundBuffer(width, height, background),
  );
}

/** Opens a clean document with a transparent background layer and an empty video timeline. */
export function newVideoDocument(
  { width, height }: VideoPreset,
  name: string | undefined,
  store: AppStore = getAppStore(),
): string {
  return openSingleLayerDocument(
    store,
    { name: name ?? nextUntitledName(store), width, height, timeline: createEmptyTimeline() },
    'Background',
    backgroundBuffer(width, height, 'transparent'),
  );
}

/** Enables a timeline on the active document as one undoable change. */
export function enableTimeline(store: AppStore = getAppStore()): boolean {
  const { activeDocumentId, documents } = store.getState();
  const doc = activeDocumentId === null ? undefined : documents[activeDocumentId]?.doc;
  if (!doc || doc.timeline) return false;

  const timeline = createEmptyTimeline();
  return commit(
    {
      label: 'Enable Timeline',
      bytes: 0,
      apply: (current) => ({ ...current, timeline }),
      revert(current) {
        const next = { ...current };
        delete next.timeline;
        return next;
      },
    },
    store,
  );
}

export interface DocumentFromPixelsParams {
  /** Document name; also the name of its single layer. */
  name: string;
  width: number;
  height: number;
  ppi?: number;
  /** Straight RGBA8, `width * height * 4` bytes, rows top to bottom. Owned by the document. */
  pixels: Uint8ClampedArray;
}

/**
 * Opens decoded image pixels as a new clean document with one pixel layer named like the
 * document (File > Open), and makes it the active tab. Returns the new document id. Throws
 * `RangeError` for an invalid size or ppi, or when `pixels` does not match the size; the store
 * is unchanged then.
 */
export function newDocumentFromPixels(
  params: DocumentFromPixelsParams,
  store: AppStore = getAppStore(),
): string {
  const { name, width, height, ppi, pixels } = params;
  if (pixels.length !== width * height * 4) {
    throw new RangeError(
      `Expected ${width}x${height} RGBA pixels (${width * height * 4} bytes), got ${pixels.length}`,
    );
  }
  return openSingleLayerDocument(
    store,
    { name, width, height, ...(ppi === undefined ? {} : { ppi }) },
    name,
    pixels,
  );
}

export interface LoadedDocumentParams {
  /** A validated document (e.g. from `deserializeProject`); its name is replaced by `name`. */
  doc: Document;
  /** Every buffer the layer tree references. Owned by the document from now on. */
  buffers: ReadonlyMap<BufferId, Uint8ClampedArray | Uint8Array>;
  name: string;
  filePath: string;
}

function remapBuffers(layers: readonly Layer[], map: ReadonlyMap<BufferId, BufferId>): Layer[] {
  return layers.map((layer) => {
    let next: Layer = layer;
    if (next.kind === 'pixel') {
      const { framing } = next;
      const buffer = map.get(next.buffer);
      if (buffer !== undefined) next = { ...next, buffer };
      if (framing) {
        const source = map.get(framing.source.buffer);
        if (source !== undefined) {
          next = {
            ...next,
            framing: { ...framing, source: { ...framing.source, buffer: source } },
          };
        }
      }
    }
    if (layer.mask && map.has(layer.mask.buffer)) {
      next = { ...next, mask: { ...layer.mask, buffer: map.get(layer.mask.buffer)! } };
    }
    if (next.kind === 'group') next = { ...next, children: remapBuffers(next.children, map) };
    return next;
  });
}

/**
 * Opens a loaded project as a new clean document with its file path, and makes it the active tab.
 * Ids are kept, except that a document id or buffer id already used by an open document (the
 * same project opened from a copy) is replaced by a fresh one. Returns the new document id.
 */
export function openLoadedDocument(
  params: LoadedDocumentParams,
  store: AppStore = getAppStore(),
): string {
  const state = store.getState();
  const used = new Set<BufferId>(state.bufferStore.keys());
  const remap = new Map<BufferId, BufferId>();
  for (const bufferId of collectBuffers(params.doc.layers)) {
    if (used.has(bufferId)) remap.set(bufferId, createId());
  }
  const id = state.documents[params.doc.id] ? createId() : params.doc.id;
  const layers = remap.size > 0 ? remapBuffers(params.doc.layers, remap) : params.doc.layers;
  const doc: Document = { ...params.doc, id, name: params.name, layers };

  const entry: DocumentEntry = {
    doc,
    history: new HistoryStack(),
    dirty: false,
    filePath: params.filePath,
  };
  for (const [bufferId, pixels] of params.buffers) {
    state.bufferStore.set(remap.get(bufferId) ?? bufferId, pixels);
  }
  store.historyBudget.register(id, entry.history);
  store.historyBudget.setActive(id);
  store.setState({
    documents: { ...state.documents, [id]: entry },
    documentOrder: [...state.documentOrder, id],
    activeDocumentId: id,
  });
  return id;
}

/**
 * Records a successful save: sets the file path and document name and clears the dirty flag.
 * `savedDoc` is the document object that was written; when the document has changed since
 * (an edit landed while the file was being written), it stays dirty.
 */
export function markSaved(
  id: string,
  savedDoc: Document,
  filePath: string,
  name: string,
  store: AppStore = getAppStore(),
): void {
  const state = store.getState();
  const entry = state.documents[id];
  if (!entry) return;
  const unchanged = entry.doc === savedDoc;
  const doc = entry.doc.name === name ? entry.doc : { ...entry.doc, name };
  store.setState({
    documents: {
      ...state.documents,
      [id]: { ...entry, doc, filePath, dirty: unchanged ? false : entry.dirty },
    },
  });
}

/** The open document whose file is `filePath` per `same`, or null. */
export function findDocumentByPath(
  filePath: string,
  same: (a: string, b: string) => boolean,
  store: AppStore = getAppStore(),
): string | null {
  const { documents, documentOrder } = store.getState();
  for (const id of documentOrder) {
    const entryPath = documents[id]?.filePath;
    if (entryPath != null && same(entryPath, filePath)) return id;
  }
  return null;
}

/**
 * Closes a document without prompting (unsaved-changes prompts belong to the caller): drops its
 * history and buffers. If it was active, the tab to its right (else left) becomes active.
 */
export function closeDocument(id: string, store: AppStore = getAppStore()): void {
  const state = store.getState();
  const entry = state.documents[id];
  if (!entry) return;

  const index = state.documentOrder.indexOf(id);
  const documentOrder = state.documentOrder.filter((docId) => docId !== id);
  let activeDocumentId = state.activeDocumentId;
  if (activeDocumentId === id) {
    activeDocumentId = documentOrder[Math.min(index, documentOrder.length - 1)] ?? null;
  }

  for (const bufferId of collectBuffers(entry.doc.layers)) state.bufferStore.delete(bufferId);
  entry.history.clear();
  store.historyBudget.unregister(id);
  store.historyBudget.setActive(activeDocumentId);

  const documents = { ...state.documents };
  delete documents[id];
  store.setState({ documents, documentOrder, activeDocumentId });
}

/** Makes an open document the active tab; unknown ids are ignored. */
export function activateDocument(id: string, store: AppStore = getAppStore()): void {
  const state = store.getState();
  if (!state.documents[id] || state.activeDocumentId === id) return;
  store.historyBudget.setActive(id);
  store.setState({ activeDocumentId: id });
}

function patchEntry(
  store: AppStore,
  id: string,
  patch: Partial<Pick<DocumentEntry, 'dirty' | 'filePath'>>,
): void {
  const state = store.getState();
  const entry = state.documents[id];
  if (!entry) return;
  if (Object.entries(patch).every(([key, value]) => entry[key as keyof typeof patch] === value)) {
    return;
  }
  store.setState({ documents: { ...state.documents, [id]: { ...entry, ...patch } } });
}

export function markDirty(id: string, store: AppStore = getAppStore()): void {
  patchEntry(store, id, { dirty: true });
}

/** Clears the unsaved-changes flag (after a successful save). */
export function markClean(id: string, store: AppStore = getAppStore()): void {
  patchEntry(store, id, { dirty: false });
}

export function setFilePath(
  id: string,
  filePath: string | null,
  store: AppStore = getAppStore(),
): void {
  patchEntry(store, id, { filePath });
}
