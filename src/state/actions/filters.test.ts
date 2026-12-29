import { expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import type { Layer, PixelLayer } from '../../core/document/types';
import { selectionFromAlpha } from '../../core/selection/selection';
import { createAppStore, type AppStore } from '../store';
import { activateDocument, closeDocument, newDocument, openLoadedDocument } from './documents';
import { applyFilter, canApplyFilter, filterTarget } from './filters';
import { redo, undo } from './history';
import { updateBuffers } from './layers';
import { enterQuickMask, setSelection } from './selection';

const layer: PixelLayer = {
  id: 'layer',
  kind: 'pixel',
  name: 'Layer',
  visible: true,
  locked: false,
  opacity: 1,
  mask: null,
  clipped: false,
  blendMode: 'normal',
  buffer: 'pixels',
  width: 4,
  height: 1,
  offsetX: -1,
  offsetY: 1,
};

const grain = { kind: 'grain', amount: 100, size: 1, seed: 42 } as const;

function setup(active: Layer = layer) {
  const store = createAppStore({ storage: null });
  const before = new Uint8ClampedArray([
    80, 80, 80, 255, 120, 120, 120, 255, 140, 140, 140, 64, 210, 210, 210, 255,
  ]);
  const id = openLoadedDocument(
    {
      doc: {
        ...createDocument({ name: 'Filters', width: 3, height: 2 }),
        layers: [active],
        activeLayerId: active.id,
        selectedLayerIds: [active.id],
      },
      name: 'Filters',
      buffers: new Map([[layer.buffer, before]]),
      filePath: 'filters.pvs',
    },
    store,
  );
  return { store, id, before };
}

const selection = selectionFromAlpha(3, 2, new Uint8Array([0, 0, 0, 0, 160, 0]))!;

it.each([{ kind: 'sharpen', amount: 100, radius: 1, threshold: 0 }, grain] as const)(
  'applies $kind only within the offset selection as one exact step',
  async (filter) => {
    const { store, id, before } = setup();
    setSelection(selection, 'Set Selection', store);
    const entry = store.getState().documents[id]!;
    const historyCount = entry.history.undoCount;
    const target = filterTarget(store.getState())!;
    expect(await applyFilter(target, filter, new AbortController().signal, store)).toBe('applied');
    const after = store.getState().bufferStore.get(layer.buffer)!;
    expect(after.slice(0, 8)).toEqual(before.slice(0, 8));
    expect(after.slice(8, 11)).not.toEqual(before.slice(8, 11));
    expect(after.slice(11)).toEqual(before.slice(11));
    expect(entry.history.undoCount).toBe(historyCount + 1);
    expect(store.getState().documents[id]!.doc.selection).toBe(entry.doc.selection);
    expect(undo(store)).toBe(true);
    expect(store.getState().bufferStore.get(layer.buffer)).toBe(before);
    expect(redo(store)).toBe(true);
    expect(store.getState().bufferStore.get(layer.buffer)).toBe(after);
  },
);

it('requires an editable pixel layer outside Quick Mask with an available buffer', () => {
  const store = createAppStore({ storage: null });
  expect(canApplyFilter(store.getState())).toBe(false);
  for (const active of [
    { ...layer, locked: true },
    { ...layer, visible: false },
    { ...layer, kind: 'group' as const, children: [], collapsed: false },
  ]) {
    expect(canApplyFilter(setup(active).store.getState())).toBe(false);
  }
  const eligible = setup().store;
  expect(canApplyFilter(eligible.getState())).toBe(true);
  enterQuickMask(eligible);
  expect(canApplyFilter(eligible.getState())).toBe(false);
  const missing = setup().store;
  updateBuffers(missing, new Map(), [layer.buffer]);
  expect(canApplyFilter(missing.getState())).toBe(false);
});

const staleness: Record<string, (store: AppStore, id: string, request: AbortController) => void> = {
  pixels: (store) => updateBuffers(store, new Map([[layer.buffer, new Uint8ClampedArray(16)]]), []),
  selection: (store) => {
    setSelection(selection, 'Set Selection', store);
  },
  document: (store, id) => {
    newDocument({ width: 1, height: 1, background: 'white' }, store);
    activateDocument(id, store);
  },
  'closed document': (store, id) => {
    closeDocument(id, store);
  },
  'active layer': (store, id) => {
    const { documents } = store.getState();
    const entry = documents[id]!;
    store.setState({
      documents: { ...documents, [id]: { ...entry, doc: { ...entry.doc, activeLayerId: null } } },
    });
  },
  cancel: (_store, _id, request) => {
    request.abort();
  },
};

it.each(Object.entries(staleness))(
  'discards pending results after a change to %s',
  async (_name, invalidate) => {
    const { store, id } = setup();
    const request = new AbortController();
    const target = filterTarget(store.getState())!;
    const pending = applyFilter(target, grain, request.signal, store);
    invalidate(store, id, request);
    const state = store.getState();
    const buffer = state.bufferStore.get(layer.buffer);
    const historyCount = state.documents[id]?.history.undoCount;
    expect(await pending).toBe('stale');
    expect(store.getState().bufferStore.get(layer.buffer)).toBe(buffer);
    expect(store.getState().documents[id]?.history.undoCount).toBe(historyCount);
  },
);
