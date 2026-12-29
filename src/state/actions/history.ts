// Undoable changes to the active document. Every document edit goes through `commit` (or
// `commitPixelCommand` for pixel edits) so it is recorded in history and marks the document dirty
// (unless the command sets `marksDirty: false`, e.g. selection changes, which are never saved).

import {
  checkSnapshotRect,
  restoreSnapshot,
  type BufferLayout,
  type PixelArray,
  type PixelRect,
  type PixelSnapshot,
} from '../../core/history/compress';
import type { Command, HistoryStack } from '../../core/history/history';
import type { BufferId, Document, Layer } from '../../core/document/types';
import { compressHistoryRect, restoreHistorySnapshot } from '../historyWorker';
import { getAppStore, type AppStore, type DocumentEntry } from '../store';

// Pixel commands compress their snapshots asynchronously, so their push lands a little after the
// edit. Pushes are queued per stack to keep history in edit order: while a stack has a queued
// push, `commit` queues its push behind it, and `undo`/`redo` queue their step behind it too, so
// they run once the edit is recorded and never step over (or drop) it.
const tails = new WeakMap<HistoryStack, Promise<void>>();
const inFlight = new Set<Promise<void>>();
const editVersions = new WeakMap<HistoryStack, number>();

function recordEdit(stack: HistoryStack): void {
  editVersions.set(stack, (editVersions.get(stack) ?? 0) + 1);
}

function enqueuePush(stack: HistoryStack, task: () => Promise<void> | void): Promise<void> {
  const run = (tails.get(stack) ?? Promise.resolve()).then(task);
  const tail: Promise<void> = run
    .catch(() => undefined)
    .finally(() => {
      inFlight.delete(tail);
      if (tails.get(stack) === tail) tails.delete(stack);
    });
  tails.set(stack, tail);
  inFlight.add(tail);
  return run;
}

function hasQueuedPush(stack: HistoryStack): boolean {
  return tails.has(stack);
}

/**
 * True while `stack` has a queued push (a pixel edit still being recorded, or an undo/redo
 * waiting for one). Menus treat this as "can undo/redo" so the request is queued, not ignored.
 */
export function hasPendingHistory(stack: HistoryStack): boolean {
  return hasQueuedPush(stack);
}

/** Resolves once every queued history push (pixel snapshot compression) has landed. */
export async function historySettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.all(inFlight);
}

function activeEntry(store: AppStore): [string, DocumentEntry] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry] : null;
}

/** Replaces document `id`'s doc; marks it dirty unless `marksDirty` is false (flag kept). */
function replaceDoc(
  store: AppStore,
  id: string,
  entry: DocumentEntry,
  doc: DocumentEntry['doc'],
  marksDirty = true,
) {
  const { documents } = store.getState();
  const dirty = marksDirty || entry.dirty;
  store.setState({ documents: { ...documents, [id]: { ...entry, doc, dirty } } });
}

function commandMarksDirty(command: Command | null): boolean {
  return command?.marksDirty !== false;
}

/**
 * Replaces document `id`'s entry with a copy (if it still owns `stack`) so store subscribers, such
 * as the status bar's HISTORY count and the Edit menu, re-render after a queued push lands.
 */
function refreshEntry(store: AppStore, id: string, stack: HistoryStack): void {
  const { documents } = store.getState();
  const entry = documents[id];
  if (!entry || entry.history !== stack) return;
  store.setState({ documents: { ...documents, [id]: { ...entry } } });
}

/**
 * Applies `command` to the active document, records it (dropping any redo steps) and marks the
 * document dirty (unless `command.marksDirty` is false). Returns false when no document is open.
 * If `apply` throws, nothing changes.
 */
export function commit(command: Command, store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const [id, entry] = active;
  const doc = command.apply(entry.doc);
  const stack = entry.history;
  if (hasQueuedPush(stack)) {
    void enqueuePush(stack, () => {
      stack.push(command);
      refreshEntry(store, id, stack);
    }).catch(() => {});
  } else {
    stack.push(command);
  }
  recordEdit(stack);
  replaceDoc(store, id, entry, doc, commandMarksDirty(command));
  return true;
}

type Step = 'undo' | 'redo';

interface PixelChange {
  width: number;
  before: PixelSnapshot;
  after: PixelSnapshot;
  prepared?: PixelArray;
}

const pixelChanges = new WeakMap<Command, PixelChange>();

function stepCommand(stack: HistoryStack, step: Step): Command | null {
  return step === 'undo' ? stack.peekUndo() : stack.peekRedo();
}

/** Runs `step` on document `id` if it still owns `stack` and the step is available. */
function applyStep(store: AppStore, id: string, stack: HistoryStack, step: Step): boolean {
  const entry = store.getState().documents[id];
  if (!entry || entry.history !== stack) return false;
  if (step === 'undo' ? !stack.canUndo : !stack.canRedo) return false;
  const command = stepCommand(stack, step);
  const doc = step === 'undo' ? stack.undo(entry.doc) : stack.redo(entry.doc);
  replaceDoc(store, id, entry, doc, commandMarksDirty(command));
  return true;
}

function largePixelStep(store: AppStore, id: string, command: Command | null): boolean {
  if (!command || typeof Worker === 'undefined') return false;
  const change = pixelChanges.get(command);
  if (!change) return false;
  const { bufferStore, documents } = store.getState();
  return (
    documents[id] !== undefined &&
    (bufferStore.get(change.before.bufferId)?.byteLength ?? 0) > 512 * 1024
  );
}

async function applyQueuedStep(
  store: AppStore,
  id: string,
  stack: HistoryStack,
  step: Step,
): Promise<void> {
  const command = stepCommand(stack, step);
  if (!command || !largePixelStep(store, id, command)) {
    applyStep(store, id, stack, step);
    return;
  }

  const change = pixelChanges.get(command)!;
  const snapshot = step === 'undo' ? change.before : change.after;
  const initial = store.getState();
  const doc = initial.documents[id]?.doc;
  const pixels = initial.bufferStore.get(snapshot.bufferId);
  if (!doc || !pixels) return;
  const prepared = await restoreHistorySnapshot(pixels, change.width, snapshot);
  const state = store.getState();
  if (
    state.documents[id]?.doc !== doc ||
    state.bufferStore.get(snapshot.bufferId) !== pixels ||
    stepCommand(stack, step) !== command
  )
    return;
  change.prepared = prepared;
  try {
    applyStep(store, id, stack, step);
  } finally {
    delete change.prepared;
  }
}

function requestStep(store: AppStore, step: Step): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const [id, entry] = active;
  const stack = entry.history;
  if (!hasQueuedPush(stack) && !largePixelStep(store, id, stepCommand(stack, step))) {
    return applyStep(store, id, stack, step);
  }
  const version = editVersions.get(stack);
  void enqueuePush(stack, () => {
    if (editVersions.get(stack) === version) return applyQueuedStep(store, id, stack, step);
  }).catch((error: unknown) => {
    console.warn('Unable to prepare history step', error);
  });
  return true;
}

/**
 * Reverts the active document's newest step. Returns false when no document is open or there is
 * nothing to undo. While a pixel edit is still being recorded the undo is queued behind it (in
 * request order) and true is returned; it runs once the edit lands (see `historySettled`).
 */
export function undo(store: AppStore = getAppStore()): boolean {
  return requestStep(store, 'undo');
}

/**
 * Re-applies the active document's next redo step. Returns false when there is none. While a
 * pixel edit is still being recorded the redo is queued behind it and true is returned.
 */
export function redo(store: AppStore = getAppStore()): boolean {
  return requestStep(store, 'redo');
}

/** A document change that travels with a pixel edit (e.g. adding the layer that is painted). */
export interface DocChange {
  apply(doc: Document): Document;
  revert(doc: Document): Document;
}

export interface PixelCommandInput {
  label: string;
  bufferId: BufferId;
  /** Dirty rectangle in buffer pixels; only this part of `before`/`after` is retained. */
  rect: PixelRect;
  /** The whole buffer before the edit (left untouched). */
  before: PixelArray;
  /** The whole buffer after the edit; it becomes the buffer's array in `bufferStore`. */
  after: PixelArray;
  docChange?: DocChange;
  /** Buffer width and channels; looked up in the document (after `docChange`) when omitted. */
  layout?: BufferLayout;
}

/** Row width and channels of `bufferId` in `doc`: pixel layers are RGBA, masks document-sized. */
export function bufferLayoutOf(doc: Document, bufferId: BufferId): BufferLayout | null {
  const visit = (layers: readonly Layer[]): BufferLayout | null => {
    for (const layer of layers) {
      if (layer.kind === 'pixel' && layer.buffer === bufferId) {
        return { width: layer.width, channels: 4 };
      }
      if (layer.mask?.buffer === bufferId) return { width: doc.width, channels: 1 };
      if (layer.kind === 'group') {
        const found = visit(layer.children);
        if (found) return found;
      }
    }
    return null;
  };
  return visit(doc.layers);
}

/** Replaces `bufferId`'s array (and the `bufferStore` map) so subscribers see the change. */
function setBuffer(store: AppStore, bufferId: BufferId, pixels: PixelArray): void {
  const { bufferStore } = store.getState();
  store.setState({ bufferStore: new Map(bufferStore).set(bufferId, pixels) });
}

function pasteSnapshot(store: AppStore, width: number, snapshot: PixelSnapshot): void {
  const current = store.getState().bufferStore.get(snapshot.bufferId);
  if (!current) throw new Error(`Buffer ${snapshot.bufferId} is not in the buffer store`);
  setBuffer(store, snapshot.bufferId, restoreSnapshot(current, width, snapshot));
}

/**
 * A command that pastes the after/before snapshot into a fresh copy of the buffer. `bytes` is
 * the compressed size of both snapshots.
 */
function pixelCommand(
  store: AppStore,
  label: string,
  width: number,
  before: PixelSnapshot,
  after: PixelSnapshot,
  docChange: DocChange | undefined,
): Command {
  const change: PixelChange = { width, before, after };
  const command: Command = {
    label,
    bytes: before.data.byteLength + after.data.byteLength,
    apply(doc) {
      const next = docChange ? docChange.apply(doc) : doc;
      if (change.prepared) setBuffer(store, after.bufferId, change.prepared);
      else pasteSnapshot(store, width, after);
      return next;
    },
    revert(doc) {
      const next = docChange ? docChange.revert(doc) : doc;
      if (change.prepared) setBuffer(store, before.bufferId, change.prepared);
      else pasteSnapshot(store, width, before);
      return next;
    },
  };
  pixelChanges.set(command, change);
  return command;
}

/**
 * Records a pixel edit of the active document. The store is updated at once (`after` becomes the
 * buffer's array, `docChange` is applied, the document is marked dirty) so painting feels
 * instant; the before/after dirty rects are then compressed off the main thread and the command
 * is pushed once they are ready. Resolves to false (changing nothing) when no document is open.
 * Throws, changing nothing, if the buffers or rect do not fit the buffer layout.
 */
export async function commitPixelCommand(
  input: PixelCommandInput,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  const active = activeEntry(store);
  if (!active) return false;
  const [id, entry] = active;
  const { label, bufferId, rect, before, after, docChange } = input;
  if (before.length !== after.length) {
    throw new RangeError(`before (${before.length}) and after (${after.length}) sizes differ`);
  }
  const doc = docChange ? docChange.apply(entry.doc) : entry.doc;
  const layout = input.layout ?? bufferLayoutOf(doc, bufferId);
  if (!layout) throw new Error(`Buffer ${bufferId} is not used by the active document`);
  const snapshotRect = { ...rect };
  checkSnapshotRect(before, layout, snapshotRect);
  const stack = entry.history;
  recordEdit(stack);

  const { documents, bufferStore } = store.getState();
  store.setState({
    bufferStore: new Map(bufferStore).set(bufferId, after),
    documents: { ...documents, [id]: { ...entry, doc, dirty: true } },
  });

  await enqueuePush(stack, async () => {
    const [beforeData, afterData] = await Promise.all([
      compressHistoryRect(before, layout, snapshotRect),
      compressHistoryRect(after, layout, snapshotRect),
    ]);
    const snapshot = (data: Uint8Array): PixelSnapshot => ({
      bufferId,
      rect: snapshotRect,
      channels: layout.channels,
      data,
    });
    stack.push(
      pixelCommand(
        store,
        label,
        layout.width,
        snapshot(beforeData),
        snapshot(afterData),
        docChange,
      ),
    );
    refreshEntry(store, id, stack);
  });
  return true;
}
