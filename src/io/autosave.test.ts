import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PixelLayer } from '../core/document/types';
import {
  closeDocument,
  markDirty,
  markSaved,
  newDocument,
  setFilePath,
} from '../state/actions/documents';
import { createAppStore, type AppStore } from '../state/store';
import {
  AUTOSAVE_INTERVAL_MS,
  autosaveNow,
  checkRecovery,
  discardRecoveryItem,
  findRecoveryItems,
  flushAutosave,
  readRecoveryIndex,
  RECOVERY_DIALOG_ID,
  restoreRecoveryItem,
  startAutosave,
  type RecoveryEntry,
} from './autosave';
import { readFile, resetVirtualFileSystem, VIRTUAL_APP_DATA_DIR, writeFileAtomic } from './native';

const RECOVERY = `${VIRTUAL_APP_DATA_DIR}/recovery`;
const copyPath = (docId: string) => `${RECOVERY}/${docId}.pvs`;

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

function layerOf(store: AppStore, docId: string): PixelLayer {
  const layer = store.getState().documents[docId]?.doc.layers[0];
  if (layer?.kind !== 'pixel') throw new Error('expected a pixel layer');
  return layer;
}

/** A pixel edit: the layer's buffer is replaced by a gradient, and the document marked dirty. */
function paint(store: AppStore, docId: string, seed: number): Uint8ClampedArray {
  const layer = layerOf(store, docId);
  const pixels = new Uint8ClampedArray(layer.width * layer.height * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + seed) % 256;
  store.getState().bufferStore.set(layer.buffer, pixels);
  markDirty(docId, store);
  return pixels;
}

let store: AppStore;
let stops: (() => void)[];

function start(target: AppStore = store): void {
  stops.push(startAutosave({ store: target, now: () => new Date() }));
}

/** Advances the fake clock by one autosave interval and waits for the writes. */
async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS);
  await flushAutosave();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
  resetVirtualFileSystem();
  store = createAppStore({ storage: null });
  stops = [];
});

afterEach(async () => {
  for (const stop of stops) stop();
  await flushAutosave();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetVirtualFileSystem();
});

describe('autosave', () => {
  it('writes a recovery copy after 120 s that restores pixel-identical after a crash', async () => {
    const id = newDocument({ name: 'Poster', width: 5, height: 3, background: 'white' }, store);
    const painted = paint(store, id, 11);
    start();

    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS - 1);
    await flushAutosave();
    expect(await exists(copyPath(id))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushAutosave();
    expect(await exists(copyPath(id))).toBe(true);
    expect(await readRecoveryIndex()).toEqual([
      { docId: id, name: 'Poster', originalPath: null, savedAt: '2026-03-04T05:08:07.000Z' },
    ]);

    // Crash: the app restarts with a fresh store over the same app data folder.
    for (const stop of stops.splice(0)) stop();
    const restarted = createAppStore({ storage: null });
    const items = await checkRecovery({ store: restarted });
    expect(items).toHaveLength(1);
    expect(restarted.getState().dialog).toEqual({ id: RECOVERY_DIALOG_ID, props: { items } });

    const item = items[0]!;
    if (item.damaged) throw new Error('copy should load');
    const restoredId = await restoreRecoveryItem(item, { store: restarted });
    const entry = restarted.getState().documents[restoredId]!;
    expect(entry.dirty).toBe(true);
    expect(entry.filePath).toBeNull();
    expect(entry.doc.name).toBe('Poster');
    expect(restarted.getState().activeDocumentId).toBe(restoredId);
    const restored = restarted.getState().bufferStore.get(layerOf(restarted, restoredId).buffer);
    expect(restored).toEqual(painted);
    expect(await exists(copyPath(id))).toBe(false);
    expect(await readRecoveryIndex()).toEqual([]);
  });

  it('keeps the original path in the index and never writes the user file', async () => {
    const id = newDocument({ name: 'Logo', width: 2, height: 2, background: 'black' }, store);
    setFilePath(id, '/docs/Logo.pvs', store);
    paint(store, id, 3);
    start();
    await tick();

    expect(await exists('/docs/Logo.pvs')).toBe(false);
    expect(await readRecoveryIndex()).toMatchObject([
      { docId: id, originalPath: '/docs/Logo.pvs' },
    ]);

    for (const stop of stops.splice(0)) stop();
    const restarted = createAppStore({ storage: null });
    const [item] = await checkRecovery({ store: restarted });
    if (!item || item.damaged) throw new Error('copy should load');
    const restoredId = await restoreRecoveryItem(item, { store: restarted });
    expect(restarted.getState().documents[restoredId]).toMatchObject({
      dirty: true,
      filePath: '/docs/Logo.pvs',
    });
  });

  it('skips clean documents and does not rewrite an unchanged document', async () => {
    const clean = newDocument({ width: 2, height: 2, background: 'white' }, store);
    const edited = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, edited, 1);
    start();

    await tick();
    expect(await exists(copyPath(clean))).toBe(false);
    const first = await readRecoveryIndex();
    expect(first.map((entry) => entry.docId)).toEqual([edited]);
    const firstBytes = await readFile(copyPath(edited));

    await tick();
    expect(await readRecoveryIndex()).toEqual(first);

    paint(store, edited, 2);
    await tick();
    const third = await readRecoveryIndex();
    expect(third[0]?.savedAt).not.toBe(first[0]?.savedAt);
    expect(await readFile(copyPath(edited))).not.toEqual(firstBytes);
  });

  it('writes the pixels captured at the tick while subsequent edits continue', async () => {
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    const original = paint(store, id, 1);
    start();

    const copying = autosaveNow();
    const newer = paint(store, id, 2);
    await Promise.all([copying, autosaveNow()]);
    const [first] = await findRecoveryItems();
    if (!first || first.damaged) throw new Error('expected the queued recovery snapshot');
    expect(first.project.buffers.get(layerOf(store, id).buffer)).toEqual(original);

    await autosaveNow();
    const [second] = await findRecoveryItems();
    if (!second || second.damaged) throw new Error('expected the next recovery snapshot');
    expect(second.project.buffers.get(layerOf(store, id).buffer)).toEqual(newer);
  });

  it('drops a pending recovery copy when the document is saved and immediately edited again', async () => {
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, id, 1);
    start();

    const copying = autosaveNow();
    await Promise.resolve(); // The queued write has started serializing.
    markSaved(id, store.getState().documents[id]!.doc, '/docs/Saved.pvs', 'Saved', store);
    const newer = paint(store, id, 2);
    await copying;
    expect(await exists(copyPath(id))).toBe(false);
    expect(await readRecoveryIndex()).toEqual([]);

    await autosaveNow();
    const [item] = await findRecoveryItems();
    if (!item || item.damaged) throw new Error('expected the next recovery snapshot');
    expect(item.project.buffers.get(layerOf(store, id).buffer)).toEqual(newer);
  });

  it('deletes the recovery copy and index entry when the document is saved', async () => {
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    const other = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, id, 1);
    paint(store, other, 2);
    start();
    await tick();
    expect(await exists(copyPath(id))).toBe(true);

    const { doc } = store.getState().documents[id]!;
    markSaved(id, doc, '/docs/Saved.pvs', 'Saved', store);
    await flushAutosave();
    expect(await exists(copyPath(id))).toBe(false);
    expect((await readRecoveryIndex()).map((entry) => entry.docId)).toEqual([other]);

    // Saved and unchanged: nothing is written again.
    await tick();
    expect(await exists(copyPath(id))).toBe(false);
  });

  it('deletes the recovery copy and index entry when the document is closed', async () => {
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, id, 1);
    start();
    await tick();
    expect(await exists(copyPath(id))).toBe(true);

    closeDocument(id, store);
    await flushAutosave();
    expect(await exists(copyPath(id))).toBe(false);
    expect(await readRecoveryIndex()).toEqual([]);
  });

  it('warns and keeps running when a document cannot be serialized', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = newDocument({ width: 2, height: 2, background: 'white' }, store);
    const fine = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, broken, 1);
    paint(store, fine, 2);
    store.getState().bufferStore.delete(layerOf(store, broken).buffer);
    start();

    await tick();
    expect(warn).toHaveBeenCalled();
    expect(await exists(copyPath(broken))).toBe(false);
    expect(await exists(copyPath(fine))).toBe(true);

    paint(store, broken, 3);
    await tick();
    expect(await exists(copyPath(broken))).toBe(true);
  });

  it('stops writing after the stop function runs', async () => {
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, id, 1);
    start();
    for (const stop of stops.splice(0)) stop();
    await tick();
    expect(await exists(copyPath(id))).toBe(false);
  });
});

describe('checkRecovery', () => {
  const entry = (docId: string, name = 'Doc'): RecoveryEntry => ({
    docId,
    name,
    originalPath: null,
    savedAt: '2026-03-04T05:06:07.000Z',
  });

  async function writeIndex(value: unknown): Promise<void> {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    await writeFileAtomic(`${RECOVERY}/index.json`, new TextEncoder().encode(text));
  }

  it('finds nothing without an index, and opens no dialog', async () => {
    expect(await checkRecovery({ store })).toEqual([]);
    expect(store.getState().dialog).toBeNull();
  });

  it('treats an invalid index as empty', async () => {
    await writeIndex('{not json');
    expect(await checkRecovery({ store })).toEqual([]);
    await writeIndex({ docId: 'abc' });
    expect(await checkRecovery({ store })).toEqual([]);
    expect(store.getState().dialog).toBeNull();
  });

  it('drops index entries whose copy is missing, and unsafe ids', async () => {
    await writeFileAtomic(copyPath('present'), new Uint8Array([1, 2, 3]));
    await writeIndex([entry('present'), entry('missing'), entry('../escape')]);
    const items = await checkRecovery({ store });
    expect(items.map((item) => item.entry.docId)).toEqual(['present']);
    expect((await readRecoveryIndex()).map((item) => item.docId)).toEqual(['present']);
  });

  it('reports a damaged copy instead of throwing, and discards it', async () => {
    await writeFileAtomic(copyPath('broken'), new TextEncoder().encode('not a zip'));
    await writeIndex([entry('broken', 'Broken')]);
    const items = await checkRecovery({ store });
    expect(items).toEqual([{ entry: entry('broken', 'Broken'), damaged: true }]);
    expect(store.getState().dialog?.id).toBe(RECOVERY_DIALOG_ID);

    await discardRecoveryItem(items[0]!);
    expect(await exists(copyPath('broken'))).toBe(false);
    expect(await readRecoveryIndex()).toEqual([]);
  });

  it('keeps pending copies from a previous session while autosave runs', async () => {
    await writeFileAtomic(copyPath('previous'), new Uint8Array([1]));
    await writeIndex([entry('previous')]);
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    paint(store, id, 1);
    start();
    await tick();
    expect((await readRecoveryIndex()).map((item) => item.docId)).toEqual(['previous', id]);
  });
});
