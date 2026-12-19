import { describe, expect, it } from 'vitest';
import { updateLayer } from '../../core/document/ops';
import type { Document } from '../../core/document/types';
import { HistoryBudget, type Command } from '../../core/history/history';
import {
  createAppStore,
  readPersistedUi,
  UI_STORAGE_KEY,
  type AppStore,
  type UiStorage,
} from '../store';
import {
  activateDocument,
  closeDocument,
  findDocumentByPath,
  markClean,
  markDirty,
  markSaved,
  newDocument,
  newDocumentFromPixels,
  openLoadedDocument,
  setFilePath,
} from './documents';
import { commit, redo, undo } from './history';

class MemoryStorage implements UiStorage {
  readonly data = new Map<string, string>();
  writes = 0;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.writes++;
    this.data.set(key, value);
  }
}

function makeStore(): AppStore {
  return createAppStore({ storage: null });
}

function renameActiveLayer(name: string, bytes = 10): Command {
  let previous = '';
  return {
    label: `Rename to ${name}`,
    bytes,
    apply(doc: Document) {
      const layer = doc.layers[0]!;
      previous = layer.name;
      return updateLayer(doc, layer.id, { name });
    },
    revert(doc: Document) {
      return updateLayer(doc, doc.layers[0]!.id, { name: previous });
    },
  };
}

function entry(store: AppStore, id: string) {
  const found = store.getState().documents[id];
  if (!found) throw new Error(`no document ${id}`);
  return found;
}

describe('store defaults', () => {
  it('starts empty with black/white colours and the carbon theme', () => {
    const state = makeStore().getState();
    expect(state.documents).toEqual({});
    expect(state.documentOrder).toEqual([]);
    expect(state.activeDocumentId).toBeNull();
    expect(state.colors).toEqual({ fg: '#000000', bg: '#ffffff' });
    expect(state.ui.theme).toBe('carbon');
    expect(state.dialog).toBeNull();
    expect(state.bufferStore.size).toBe(0);
  });
});

describe('newDocument', () => {
  it('opens and activates a document with a filled background layer', () => {
    const store = makeStore();
    const id = newDocument({ width: 4, height: 3, background: 'white' }, store);
    const state = store.getState();
    const { doc, dirty, filePath } = entry(store, id);

    expect(state.activeDocumentId).toBe(id);
    expect(state.documentOrder).toEqual([id]);
    expect(dirty).toBe(false);
    expect(filePath).toBeNull();
    expect(doc).toMatchObject({ name: 'Untitled-1', width: 4, height: 3, ppi: 72 });
    expect(doc.layers).toHaveLength(1);
    const layer = doc.layers[0]!;
    expect(layer).toMatchObject({ kind: 'pixel', name: 'Background', width: 4, height: 3 });
    expect(doc.activeLayerId).toBe(layer.id);
    expect(doc.selectedLayerIds).toEqual([layer.id]);

    const buffer = layer.kind === 'pixel' ? state.bufferStore.get(layer.buffer) : undefined;
    expect(buffer).toBeInstanceOf(Uint8ClampedArray);
    expect(buffer).toHaveLength(4 * 3 * 4);
    expect(buffer!.every((v) => v === 255)).toBe(true);
  });

  it('fills black opaque and keeps transparent backgrounds as a cleared pixel layer', () => {
    const store = makeStore();
    const black = entry(store, newDocument({ width: 2, height: 2, background: 'black' }, store));
    const clear = entry(
      store,
      newDocument(
        { name: 'Clear', width: 2, height: 2, ppi: 300, background: 'transparent' },
        store,
      ),
    );
    const buffers = store.getState().bufferStore;
    const pixels = (doc: Document) => {
      const layer = doc.layers[0]!;
      return layer.kind === 'pixel' ? Array.from(buffers.get(layer.buffer)!) : [];
    };

    expect(pixels(black.doc).slice(0, 4)).toEqual([0, 0, 0, 255]);
    expect(clear.doc).toMatchObject({ name: 'Clear', ppi: 300 });
    expect(clear.doc.layers[0]!.kind).toBe('pixel');
    expect(pixels(clear.doc).every((v) => v === 0)).toBe(true);
  });

  it('numbers untitled documents and rejects invalid sizes without changing state', () => {
    const store = makeStore();
    newDocument({ width: 1, height: 1, background: 'white' }, store);
    const second = newDocument({ width: 1, height: 1, background: 'white' }, store);
    expect(entry(store, second).doc.name).toBe('Untitled-2');

    expect(() => newDocument({ width: 0, height: 1, background: 'white' }, store)).toThrow(
      RangeError,
    );
    expect(store.getState().documentOrder).toHaveLength(2);
  });
});

describe('newDocumentFromPixels', () => {
  it('opens decoded pixels as a clean single-layer document named after the file', () => {
    const store = makeStore();
    const pixels = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
    const id = newDocumentFromPixels(
      { name: 'photo', width: 2, height: 1, ppi: 300, pixels },
      store,
    );
    const { doc, dirty, filePath } = entry(store, id);
    expect(store.getState().activeDocumentId).toBe(id);
    expect([doc.name, doc.width, doc.height, doc.ppi]).toEqual(['photo', 2, 1, 300]);
    expect([dirty, filePath]).toEqual([false, null]);
    expect(doc.layers).toHaveLength(1);
    const layer = doc.layers[0]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    expect([layer.name, layer.width, layer.height, doc.activeLayerId]).toEqual([
      'photo',
      2,
      1,
      layer.id,
    ]);
    expect(store.getState().bufferStore.get(layer.buffer)).toBe(pixels);
  });

  it('rejects mismatched pixels or sizes without changing state', () => {
    const store = makeStore();
    const pixels = new Uint8ClampedArray(4);
    expect(() => newDocumentFromPixels({ name: 'a', width: 2, height: 1, pixels }, store)).toThrow(
      RangeError,
    );
    expect(() =>
      newDocumentFromPixels({ name: 'a', width: 1, height: 1, ppi: 0, pixels }, store),
    ).toThrow(RangeError);
    expect(store.getState().documentOrder).toEqual([]);
    expect(store.getState().bufferStore.size).toBe(0);
  });
});

describe('activateDocument and closeDocument', () => {
  it('switches the active tab and ignores unknown ids', () => {
    const store = makeStore();
    const a = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const b = newDocument({ width: 1, height: 1, background: 'white' }, store);
    expect(store.getState().activeDocumentId).toBe(b);

    activateDocument(a, store);
    expect(store.getState().activeDocumentId).toBe(a);
    expect(store.historyBudget.activeId).toBe(a);

    activateDocument('missing', store);
    expect(store.getState().activeDocumentId).toBe(a);
  });

  it('activates the right neighbour (else left) when closing the active tab', () => {
    const store = makeStore();
    const a = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const b = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const c = newDocument({ width: 1, height: 1, background: 'white' }, store);

    activateDocument(b, store);
    closeDocument(b, store);
    expect(store.getState().documentOrder).toEqual([a, c]);
    expect(store.getState().activeDocumentId).toBe(c);

    closeDocument(c, store);
    expect(store.getState().activeDocumentId).toBe(a);

    closeDocument(a, store);
    expect(store.getState().documents).toEqual({});
    expect(store.getState().activeDocumentId).toBeNull();
    expect(store.historyBudget.activeId).toBeNull();
    expect(store.getState().bufferStore.size).toBe(0);
  });

  it('keeps the active tab when closing a background tab', () => {
    const store = makeStore();
    const a = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const b = newDocument({ width: 1, height: 1, background: 'white' }, store);
    closeDocument(a, store);
    expect(store.getState().activeDocumentId).toBe(b);
    closeDocument('missing', store);
    expect(store.getState().documentOrder).toEqual([b]);
  });
});

describe('history budget registration', () => {
  it('registers each new document stack and unregisters it on close', () => {
    const budget = new HistoryBudget();
    const store = createAppStore({ storage: null, historyBudget: budget });
    expect(store.historyBudget).toBe(budget);

    const a = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const b = newDocument({ width: 1, height: 1, background: 'white' }, store);
    expect(budget.getStack(a)).toBe(entry(store, a).history);
    expect(budget.getStack(b)).toBe(entry(store, b).history);
    expect(budget.activeId).toBe(b);

    commit(renameActiveLayer('x', 100), store);
    expect(budget.totalBytes).toBe(100);

    closeDocument(b, store);
    expect(budget.getStack(b)).toBeUndefined();
    expect(budget.totalBytes).toBe(0);
    expect(budget.activeId).toBe(a);
  });
});

describe('commit, undo and redo', () => {
  it('updates the active document and its dirty flag', () => {
    const store = makeStore();
    const id = newDocument({ width: 2, height: 2, background: 'white' }, store);
    const layerName = () => entry(store, id).doc.layers[0]!.name;

    expect(commit(renameActiveLayer('Sky'), store)).toBe(true);
    expect(layerName()).toBe('Sky');
    expect(entry(store, id).dirty).toBe(true);
    expect(entry(store, id).history.undoLabel).toBe('Rename to Sky');

    markClean(id, store);
    expect(undo(store)).toBe(true);
    expect(layerName()).toBe('Background');
    expect(entry(store, id).dirty).toBe(true);

    markClean(id, store);
    expect(redo(store)).toBe(true);
    expect(layerName()).toBe('Sky');
    expect(entry(store, id).dirty).toBe(true);
  });

  it('is a no-op without an active document or available step', () => {
    const store = makeStore();
    expect(commit(renameActiveLayer('x'), store)).toBe(false);
    expect(undo(store)).toBe(false);
    expect(redo(store)).toBe(false);

    const id = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const before = store.getState();
    expect(undo(store)).toBe(false);
    expect(redo(store)).toBe(false);
    expect(store.getState()).toBe(before);
    expect(entry(store, id).dirty).toBe(false);
  });

  it('acts on the active document only and drops redo steps on a new commit', () => {
    const store = makeStore();
    const a = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const b = newDocument({ width: 1, height: 1, background: 'white' }, store);
    commit(renameActiveLayer('B1'), store);
    activateDocument(a, store);
    commit(renameActiveLayer('A1'), store);
    undo(store);

    expect(entry(store, a).doc.layers[0]!.name).toBe('Background');
    expect(entry(store, b).doc.layers[0]!.name).toBe('B1');

    commit(renameActiveLayer('A2'), store);
    expect(entry(store, a).history.canRedo).toBe(false);
    expect(redo(store)).toBe(false);
  });

  it('leaves state untouched when a command throws', () => {
    const store = makeStore();
    const id = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const failing: Command = {
      label: 'Fail',
      bytes: 0,
      apply() {
        throw new Error('boom');
      },
      revert: (doc) => doc,
    };
    expect(() => commit(failing, store)).toThrow('boom');
    expect(entry(store, id).history.canUndo).toBe(false);
    expect(entry(store, id).dirty).toBe(false);
  });
});

describe('dirty flag and file path', () => {
  it('marks dirty/clean and sets the file path', () => {
    const store = makeStore();
    const id = newDocument({ width: 1, height: 1, background: 'white' }, store);
    markDirty(id, store);
    expect(entry(store, id).dirty).toBe(true);
    markClean(id, store);
    expect(entry(store, id).dirty).toBe(false);

    setFilePath(id, 'C:/images/a.pvs', store);
    expect(entry(store, id).filePath).toBe('C:/images/a.pvs');

    const before = store.getState();
    markClean(id, store);
    markDirty('missing', store);
    expect(store.getState()).toBe(before);
  });
});

describe('opening loaded projects and saving', () => {
  function loaded(store: AppStore) {
    const base = entry(store, newDocument({ width: 2, height: 1, background: 'white' }, store)).doc;
    const layer = base.layers[0]!;
    const doc: Document = {
      ...base,
      layers: [{ ...layer, mask: { buffer: 'mask-1', enabled: true } }],
    };
    const pixelBuffer = layer.kind === 'pixel' ? layer.buffer : '';
    return { doc, pixelBuffer };
  }

  it('opens a clean document with its path and buffers, renaming ids only on collision', () => {
    const store = makeStore();
    const { doc, pixelBuffer } = loaded(store);
    const pixels = new Uint8ClampedArray(8).fill(7);
    const mask = Uint8Array.from([1, 2]);
    const id = openLoadedDocument(
      {
        doc,
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          [pixelBuffer, pixels],
          ['mask-1', mask],
        ]),
        name: 'Project',
        filePath: '/p/project.pvs',
      },
      store,
    );
    // The document id and its pixel buffer were taken by the document `loaded` created.
    expect(id).not.toBe(doc.id);
    const opened = entry(store, id);
    expect(opened).toMatchObject({ dirty: false, filePath: '/p/project.pvs' });
    expect(opened.doc.name).toBe('Project');
    expect(store.getState().activeDocumentId).toBe(id);
    const layer = opened.doc.layers[0]!;
    expect(layer.kind === 'pixel' && layer.buffer).not.toBe(pixelBuffer);
    expect(layer.mask?.buffer).toBe('mask-1');
    const { bufferStore } = store.getState();
    expect(layer.kind === 'pixel' && bufferStore.get(layer.buffer)).toBe(pixels);
    expect(bufferStore.get('mask-1')).toBe(mask);
    expect(findDocumentByPath('/p/project.pvs', (a, b) => a === b, store)).toBe(id);
    expect(findDocumentByPath('/p/other.pvs', (a, b) => a === b, store)).toBeNull();
  });

  it('marks a saved document clean with its new path and name', () => {
    const store = makeStore();
    const id = newDocument({ width: 1, height: 1, background: 'white' }, store);
    markDirty(id, store);
    const saved = entry(store, id).doc;
    markSaved(id, saved, '/p/new.pvs', 'new', store);
    expect(entry(store, id)).toMatchObject({ dirty: false, filePath: '/p/new.pvs' });
    expect(entry(store, id).doc.name).toBe('new');
  });

  it('keeps the document dirty when it changed while saving', () => {
    const store = makeStore();
    const id = newDocument({ width: 1, height: 1, background: 'white' }, store);
    const saved = entry(store, id).doc;
    commit(renameActiveLayer('changed'), store);
    markSaved(id, saved, '/p/new.pvs', 'new', store);
    expect(entry(store, id)).toMatchObject({ dirty: true, filePath: '/p/new.pvs' });
  });
});

describe('UI persistence', () => {
  it('round-trips theme and panel visibility through storage', () => {
    const storage = new MemoryStorage();
    const first = createAppStore({ storage });
    expect(first.getState().ui.theme).toBe('carbon');

    const { ui } = first.getState();
    first.setState({ ui: { ...ui, theme: 'lab', panels: { ...ui.panels, layers: false } } });
    expect(JSON.parse(storage.getItem(UI_STORAGE_KEY)!)).toEqual({
      theme: 'lab',
      panels: { properties: true, layers: false },
    });

    const second = createAppStore({ storage });
    expect(second.getState().ui).toMatchObject({
      theme: 'lab',
      panels: { properties: true, layers: false },
    });
  });

  it('only writes when theme or panels change', () => {
    const storage = new MemoryStorage();
    const store = createAppStore({ storage });
    store.setState({ activeToolId: 'brush' });
    store.setState({ ui: { ...store.getState().ui, rulers: true } });
    expect(storage.writes).toBe(0);
  });

  it('falls back to defaults on invalid JSON, invalid values or a throwing storage', () => {
    const storage = new MemoryStorage();
    storage.data.set(UI_STORAGE_KEY, '{not json');
    expect(createAppStore({ storage }).getState().ui.theme).toBe('carbon');

    storage.data.set(UI_STORAGE_KEY, JSON.stringify({ theme: 'neon', panels: { layers: 'no' } }));
    expect(readPersistedUi(storage)).toEqual({
      theme: 'carbon',
      panels: { properties: true, layers: true },
    });

    storage.data.set(UI_STORAGE_KEY, '[1,2]');
    expect(readPersistedUi(storage).theme).toBe('carbon');

    const throwing: UiStorage = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('full');
      },
    };
    const store = createAppStore({ storage: throwing });
    expect(store.getState().ui.theme).toBe('carbon');
    expect(() => store.setState({ ui: { ...store.getState().ui, theme: 'lab' } })).not.toThrow();
  });
});
