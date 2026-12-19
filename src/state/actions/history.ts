// Undoable changes to the active document. Every document edit goes through `commit` so it is
// recorded in history and marks the document dirty.

import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore, type DocumentEntry } from '../store';

function activeEntry(store: AppStore): [string, DocumentEntry] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry] : null;
}

function replaceDoc(store: AppStore, id: string, entry: DocumentEntry, doc: DocumentEntry['doc']) {
  const { documents } = store.getState();
  store.setState({ documents: { ...documents, [id]: { ...entry, doc, dirty: true } } });
}

/**
 * Applies `command` to the active document, records it (dropping any redo steps) and marks the
 * document dirty. Returns false when no document is open. If `apply` throws, nothing changes.
 */
export function commit(command: Command, store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const [id, entry] = active;
  const doc = command.apply(entry.doc);
  entry.history.push(command);
  replaceDoc(store, id, entry, doc);
  return true;
}

/** Reverts the active document's newest step. Returns false when there is nothing to undo. */
export function undo(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active || !active[1].history.canUndo) return false;
  const [id, entry] = active;
  replaceDoc(store, id, entry, entry.history.undo(entry.doc));
  return true;
}

/** Re-applies the active document's next redo step. Returns false when there is none. */
export function redo(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active || !active[1].history.canRedo) return false;
  const [id, entry] = active;
  replaceDoc(store, id, entry, entry.history.redo(entry.doc));
  return true;
}
