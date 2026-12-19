// Document lifecycle actions: open/close/activate tabs, dirty flag and file path.

import { createDocument, createId } from '../../core/document/ops';
import { collectBuffers, insertAt } from '../../core/document/tree';
import type { PixelLayer } from '../../core/document/types';
import { HistoryStack } from '../../core/history/history';
import { getAppStore, type AppStore, type DocumentEntry } from '../store';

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

/**
 * Opens a new document with one document-sized pixel layer named "Background" (filled, or fully
 * transparent), makes it the active tab and registers its history with the shared budget.
 * Returns the new document id. Throws `RangeError` for an invalid size or ppi.
 */
export function newDocument(params: NewDocumentParams, store: AppStore = getAppStore()): string {
  const { width, height, ppi, background } = params;
  const name = params.name ?? nextUntitledName(store);
  const empty = createDocument({ name, width, height, ...(ppi === undefined ? {} : { ppi }) });

  const layer: PixelLayer = {
    id: createId(),
    kind: 'pixel',
    name: 'Background',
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
    activeLayerId: layer.id,
    selectedLayerIds: [layer.id],
  };

  const entry: DocumentEntry = { doc, history: new HistoryStack(), dirty: false, filePath: null };
  const state = store.getState();
  state.bufferStore.set(layer.buffer, backgroundBuffer(width, height, background));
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
