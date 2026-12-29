// Autosave and crash recovery. Every `intervalMs` (2 minutes), each dirty document that changed
// since its last autosave is written as a `.pvs` recovery copy to `<appDataDir>/recovery/<docId>.pvs`,
// next to `recovery/index.json` listing name, original path and timestamp. Copies are removed when
// the document is saved or closed. On startup `checkRecovery` lists the copies a previous session
// left behind and opens the Recovery dialog. Recovery copies never touch the user's own files.

import { collectBuffers } from '../core/document/tree';
import type { BufferId, Document } from '../core/document/types';
import { deserializeProject, type LoadedProject, type PixelData } from '../core/project/format';
import { markDirty, openLoadedDocument, setFilePath } from '../state/actions/documents';
import { openDialog } from '../state/actions/ui';
import { getAppStore, type AppState, type AppStore } from '../state/store';
import { PROJECT_APP } from './fileActions';
import { appDataDir, listDir, NativeError, readFile, removeFile, writeFileAtomic } from './native';
import { pngCodec } from './pngCodecAdapter';
import { serializeRecoveryProject } from './projectSerialization';

export const AUTOSAVE_INTERVAL_MS = 120_000;
export const RECOVERY_FOLDER = 'recovery';
export const RECOVERY_INDEX = 'index.json';
export const RECOVERY_DIALOG_ID = 'recovery';

/** One recovery copy as listed in `recovery/index.json`. */
export interface RecoveryEntry {
  docId: string;
  name: string;
  /** The document's own file when it had one, else null. Never written by autosave. */
  originalPath: string | null;
  /** ISO 8601 time of the autosave. */
  savedAt: string;
}

/** A recovery copy found at startup: loadable (`project`) or `damaged`. */
export type RecoveryItem =
  | { entry: RecoveryEntry; damaged: false; project: LoadedProject }
  | { entry: RecoveryEntry; damaged: true };

export interface RecoveryDialogProps {
  items: RecoveryItem[];
}

// ---------------------------------------------------------------------------------------------
// Files

async function recoveryDir(): Promise<string> {
  const base = (await appDataDir()).replace(/[\\/]+$/, '');
  return `${base}/${RECOVERY_FOLDER}`;
}

async function copyPath(docId: string): Promise<string> {
  return `${await recoveryDir()}/${docId}.pvs`;
}

/** Recovery file names are document ids: anything that could leave the folder is refused. */
function isSafeDocId(docId: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(docId);
}

function parseEntry(value: unknown): RecoveryEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const { docId, name, originalPath, savedAt } = record;
  if (typeof docId !== 'string' || !isSafeDocId(docId)) return null;
  if (typeof name !== 'string' || typeof savedAt !== 'string') return null;
  if (originalPath !== null && typeof originalPath !== 'string') return null;
  if (Number.isNaN(Date.parse(savedAt))) return null;
  return { docId, name, originalPath, savedAt };
}

/** Reads the index; a missing or invalid index is empty, invalid entries are dropped. */
export async function readRecoveryIndex(): Promise<RecoveryEntry[]> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(`${await recoveryDir()}/${RECOVERY_INDEX}`);
  } catch {
    return [];
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return [];
  }
  if (!Array.isArray(json)) return [];
  const entries = new Map<string, RecoveryEntry>();
  for (const value of json) {
    const entry = parseEntry(value);
    if (entry) entries.set(entry.docId, entry);
  }
  return [...entries.values()];
}

async function writeRecoveryIndex(entries: readonly RecoveryEntry[]): Promise<void> {
  const bytes = new TextEncoder().encode(`${JSON.stringify(entries, null, 2)}\n`);
  await writeFileAtomic(`${await recoveryDir()}/${RECOVERY_INDEX}`, bytes);
}

async function updateIndex(change: (entries: RecoveryEntry[]) => RecoveryEntry[]): Promise<void> {
  await writeRecoveryIndex(change(await readRecoveryIndex()));
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await removeFile(path);
  } catch (error) {
    if (!(error instanceof NativeError && error.code === 'not-found')) throw error;
  }
}

/** Deletes a recovery copy and its index entry. */
async function deleteCopy(docId: string): Promise<void> {
  await removeIfPresent(await copyPath(docId));
  await updateIndex((entries) => entries.filter((entry) => entry.docId !== docId));
}

// Every recovery file operation runs through one queue, so a copy being written, a copy being
// removed and index updates never interleave (the index is read-modify-write).
let queue: Promise<void> = Promise.resolve();

function enqueue(task: () => Promise<void>): Promise<void> {
  const run = queue.then(task);
  queue = run.catch((error: unknown) => {
    console.warn('Autosave: a recovery file operation failed', error);
  });
  return run;
}

/** Resolves once every queued recovery file operation has finished (tests, shutdown). */
export async function flushAutosave(): Promise<void> {
  let current: Promise<void>;
  do {
    current = queue;
    await current;
  } while (current !== queue);
}

// ---------------------------------------------------------------------------------------------
// Autosave

/** What a document looked like at its last autosave; a match means nothing to write. */
interface Snapshot {
  doc: Document;
  filePath: string | null;
  buffers: ReadonlyMap<BufferId, PixelData>;
}

function bufferRefs(state: AppState, doc: Document): Snapshot['buffers'] {
  // Store edits replace pixel arrays. Retain the references paired with this document version.
  const buffers = new Map<BufferId, PixelData>();
  for (const id of collectBuffers(doc.layers)) {
    const pixels = state.bufferStore.get(id);
    if (pixels) buffers.set(id, pixels);
  }
  return buffers;
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  if (a.doc !== b.doc || a.filePath !== b.filePath || a.buffers.size !== b.buffers.size) {
    return false;
  }
  for (const [id, pixels] of a.buffers) {
    if (b.buffers.get(id) !== pixels) return false;
  }
  return true;
}

export interface AutosaveOptions {
  store?: AppStore;
  intervalMs?: number;
  /** Clock for the index timestamps. */
  now?: () => Date;
}

interface AutosaveContext {
  store: AppStore;
  now: () => Date;
  snapshots: Map<string, Snapshot>;
  /** One pending snapshot per document, invalidated on save or close. */
  pending: Map<string, Snapshot>;
  /** Documents that may have a recovery copy on disk. */
  tracked: Set<string>;
}

async function writeCopy(context: AutosaveContext, docId: string, snapshot: Snapshot) {
  const { store, now, snapshots, pending, tracked } = context;
  if (pending.get(docId) !== snapshot) return;
  let bytes: Uint8Array;
  try {
    bytes = await serializeRecoveryProject(snapshot.doc, snapshot.buffers, PROJECT_APP);
  } catch (error) {
    console.warn(`Autosave: "${snapshot.doc.name}" could not be serialized`, error);
    return;
  }
  // Saved, closed or no longer dirty while serializing: the copy is not wanted any more.
  const entry = store.getState().documents[docId];
  if (!entry?.dirty || pending.get(docId) !== snapshot) return;
  // Recorded before writing, so a save or close during the write still deletes the copy after.
  snapshots.set(docId, snapshot);
  tracked.add(docId);
  try {
    await writeFileAtomic(await copyPath(docId), bytes, { allowTransfer: true });
    const record: RecoveryEntry = {
      docId,
      name: snapshot.doc.name,
      originalPath: snapshot.filePath,
      savedAt: now().toISOString(),
    };
    await updateIndex((entries) => [...entries.filter((item) => item.docId !== docId), record]);
  } catch (error) {
    if (snapshots.get(docId) === snapshot) snapshots.delete(docId);
    throw error;
  }
}

/** One autosave pass: queues a recovery copy for every dirty document changed since the last. */
function autosaveTick(context: AutosaveContext): Promise<void> {
  const state = context.store.getState();
  const tasks: Promise<void>[] = [];
  for (const docId of state.documentOrder) {
    const entry = state.documents[docId];
    if (!entry?.dirty || !isSafeDocId(docId) || context.pending.has(docId)) continue;
    const snapshot: Snapshot = {
      doc: entry.doc,
      filePath: entry.filePath,
      buffers: bufferRefs(state, entry.doc),
    };
    const previous = context.snapshots.get(docId);
    if (previous && sameSnapshot(previous, snapshot)) continue;
    context.pending.set(docId, snapshot);
    tasks.push(
      enqueue(async () => {
        try {
          await writeCopy(context, docId, snapshot);
        } finally {
          if (context.pending.get(docId) === snapshot) context.pending.delete(docId);
        }
      }).catch(() => undefined),
    );
  }
  return Promise.all(tasks).then(() => undefined);
}

/** The running autosave, so tests can trigger a pass without waiting for the timer. */
let activeContext: AutosaveContext | null = null;

/** Runs an autosave pass now (if autosave is running) and waits for its writes. */
export async function autosaveNow(): Promise<void> {
  if (activeContext) await autosaveTick(activeContext);
  await flushAutosave();
}

/**
 * Starts autosaving the store's documents every `intervalMs`, and deletes recovery copies when a
 * document is saved (dirty → clean with a file path) or closed. Returns the stop function.
 */
export function startAutosave(options: AutosaveOptions = {}): () => void {
  const context: AutosaveContext = {
    store: options.store ?? getAppStore(),
    now: options.now ?? (() => new Date()),
    snapshots: new Map(),
    pending: new Map(),
    tracked: new Set(),
  };
  activeContext = context;

  const discard = (docId: string) => {
    context.snapshots.delete(docId);
    context.pending.delete(docId);
    if (context.tracked.delete(docId)) void enqueue(() => deleteCopy(docId)).catch(() => undefined);
  };
  const unsubscribe = context.store.subscribe((state, previous) => {
    if (state.documents === previous.documents) return;
    for (const [docId, before] of Object.entries(previous.documents)) {
      if (!context.tracked.has(docId) && !context.pending.has(docId)) continue;
      const after = state.documents[docId];
      if (!after) discard(docId);
      else if (before.dirty && !after.dirty && after.filePath !== null) discard(docId);
    }
  });
  const timer = setInterval(() => {
    void autosaveTick(context);
  }, options.intervalMs ?? AUTOSAVE_INTERVAL_MS);

  return () => {
    clearInterval(timer);
    unsubscribe();
    if (activeContext === context) activeContext = null;
  };
}

// ---------------------------------------------------------------------------------------------
// Recovery

export interface RecoveryOptions {
  store?: AppStore;
}

/**
 * Lists the recovery copies left by a previous session: index entries whose file still exists,
 * each loaded (or marked damaged). Entries without a file are dropped from the index.
 */
export async function findRecoveryItems(): Promise<RecoveryItem[]> {
  const items: RecoveryItem[] = [];
  await enqueue(async () => {
    const entries = await readRecoveryIndex();
    if (entries.length === 0) return;
    let files: Set<string>;
    try {
      files = new Set(await listDir(await recoveryDir()));
    } catch {
      files = new Set();
    }
    const present = entries.filter((entry) => files.has(`${entry.docId}.pvs`));
    if (present.length !== entries.length) await writeRecoveryIndex(present);
    for (const entry of present) {
      try {
        const bytes = await readFile(await copyPath(entry.docId));
        items.push({ entry, damaged: false, project: await deserializeProject(bytes, pngCodec) });
      } catch {
        items.push({ entry, damaged: true });
      }
    }
  });
  return items;
}

/**
 * Startup check: opens the Recovery dialog when recovery copies exist. Resolves to the items
 * listed (empty when there is nothing to recover). Never throws.
 */
export async function checkRecovery(options: RecoveryOptions = {}): Promise<RecoveryItem[]> {
  const store = options.store ?? getAppStore();
  let items: RecoveryItem[];
  try {
    items = await findRecoveryItems();
  } catch (error) {
    console.warn('Recovery: the recovery folder could not be read', error);
    return [];
  }
  if (items.length > 0) {
    const props: RecoveryDialogProps = { items };
    openDialog(RECOVERY_DIALOG_ID, { ...props }, store);
  }
  return items;
}

/**
 * Opens a recovered document as a new unsaved document (with its original path, if any) and
 * deletes its recovery copy. Returns the new document id.
 */
export async function restoreRecoveryItem(
  item: RecoveryItem & { damaged: false },
  options: RecoveryOptions = {},
): Promise<string> {
  const store = options.store ?? getAppStore();
  const { entry, project } = item;
  const id = openLoadedDocument(
    {
      doc: project.doc,
      buffers: project.buffers,
      name: project.doc.name,
      filePath: entry.originalPath ?? '',
    },
    store,
  );
  setFilePath(id, entry.originalPath, store);
  markDirty(id, store);
  await enqueue(() => deleteCopy(entry.docId));
  return id;
}

/** Deletes a recovery copy and its index entry without opening it. */
export async function discardRecoveryItem(item: RecoveryItem): Promise<void> {
  await enqueue(() => deleteCopy(item.entry.docId));
}
