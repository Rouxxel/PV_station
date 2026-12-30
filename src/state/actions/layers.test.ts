import { describe, expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import type { Document, GroupLayer, Layer, PixelLayer } from '../../core/document/types';
import { createAppStore, type AppStore } from '../store';
import { closeDocument, openLoadedDocument } from './documents';
import { redo, undo } from './history';
import {
  addLayer,
  arrangeLayers,
  cancelLayerPreview,
  deleteLayers,
  duplicateLayers,
  layerRows,
  nextLayerName,
  previewBlendMode,
  previewOpacity,
  reorderLayer,
  setBlendMode,
  setOpacity,
  subscribeLayerNotices,
  topSelectedLayers,
  rangeSelect,
  renameLayer,
  selectLayer,
  setLocked,
  setVisible,
  stepActiveLayer,
  toggleSelect,
} from './layers';

function pixel(id: string): PixelLayer {
  return {
    id,
    kind: 'pixel',
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: `buf-${id}`,
    width: 1,
    height: 1,
    offsetX: 0,
    offsetY: 0,
  };
}

function group(id: string, children: Layer[], collapsed = false): GroupLayer {
  return {
    id,
    kind: 'group',
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'pass-through',
    children,
    collapsed,
  };
}

/** Bottom -> top: a, g(b, c), d. Panel rows top -> bottom: d, g, c, b, a. */
function setup(): AppStore {
  const store = createAppStore({ storage: null });
  const layers = [pixel('a'), group('g', [pixel('b'), pixel('c')]), pixel('d')];
  const doc: Document = {
    ...createDocument({ name: 'T', width: 1, height: 1 }),
    layers,
    activeLayerId: 'a',
    selectedLayerIds: ['a'],
  };
  const buffers = new Map(
    ['a', 'b', 'c', 'd'].map((id) => [`buf-${id}`, new Uint8ClampedArray(4)]),
  );
  openLoadedDocument({ doc, buffers, name: 'T', filePath: 'C:/t.pvs' }, store);
  return store;
}

function current(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

describe('layerRows', () => {
  it('lists the topmost layer first, groups above their children', () => {
    const doc = current(setup()).doc;
    expect(layerRows(doc.layers).map((row) => [row.layer.id, row.depth])).toEqual([
      ['d', 0],
      ['g', 0],
      ['c', 1],
      ['b', 1],
      ['a', 0],
    ]);
  });

  it('leaves out the children of collapsed groups', () => {
    const rows = layerRows([pixel('a'), group('g', [pixel('b')], true)]);
    expect(rows.map((row) => row.layer.id)).toEqual(['g', 'a']);
  });
});

describe('selection', () => {
  it('is not an undo step and does not mark the document dirty', () => {
    const store = setup();
    expect(selectLayer('d', store)).toBe(true);
    const entry = current(store);
    expect(entry.doc.activeLayerId).toBe('d');
    expect(entry.doc.selectedLayerIds).toEqual(['d']);
    expect(entry.history.canUndo).toBe(false);
    expect(entry.dirty).toBe(false);
    expect(selectLayer('d', store)).toBe(false);
  });

  it('toggles layers in and out, keeping the last one', () => {
    const store = setup();
    toggleSelect('c', store);
    expect(current(store).doc.selectedLayerIds).toEqual(['a', 'c']);
    expect(current(store).doc.activeLayerId).toBe('c');
    toggleSelect('c', store);
    expect(current(store).doc.selectedLayerIds).toEqual(['a']);
    expect(current(store).doc.activeLayerId).toBe('a');
    expect(toggleSelect('a', store)).toBe(false);
    expect(current(store).doc.selectedLayerIds).toEqual(['a']);
  });

  it('range-selects visual rows from the active layer, which stays active', () => {
    const store = setup();
    selectLayer('c', store);
    rangeSelect('d', store);
    expect(current(store).doc.selectedLayerIds).toEqual(['d', 'g', 'c']);
    expect(current(store).doc.activeLayerId).toBe('c');
    rangeSelect('a', store);
    expect(current(store).doc.selectedLayerIds).toEqual(['c', 'b', 'a']);
  });

  it('steps the active layer through the rows and stops at the ends', () => {
    const store = setup();
    expect(stepActiveLayer(1, store)).toBe(false);
    expect(stepActiveLayer(-1, store)).toBe(true);
    expect(current(store).doc.activeLayerId).toBe('b');
    stepActiveLayer(-1, store);
    stepActiveLayer(-1, store);
    stepActiveLayer(-1, store);
    expect(current(store).doc.activeLayerId).toBe('d');
    expect(stepActiveLayer(-1, store)).toBe(false);
    expect(current(store).history.canUndo).toBe(false);
  });
});

describe('layer property commands', () => {
  it('hides, locks and renames as one undoable step each', () => {
    const store = setup();
    expect(setVisible('b', false, store)).toBe(true);
    expect(setLocked('b', true, store)).toBe(true);
    expect(renameLayer('b', '  Sky  ', store)).toBe(true);
    const entry = current(store);
    expect(entry.history.undoLabels()).toEqual(['Hide Layer', 'Lock Layer', 'Rename Layer']);
    expect(entry.dirty).toBe(true);
    const find = () => {
      const g = current(store).doc.layers[1] as GroupLayer;
      return g.children[0]!;
    };
    expect(find()).toMatchObject({ visible: false, locked: true, name: 'Sky' });

    undo(store);
    expect(find().name).toBe('b');
    undo(store);
    expect(find().locked).toBe(false);
    undo(store);
    expect(find().visible).toBe(true);
    redo(store);
    redo(store);
    redo(store);
    expect(find()).toMatchObject({ visible: false, locked: true, name: 'Sky' });
  });

  it('records nothing for no-op changes and rejects empty names', () => {
    const store = setup();
    expect(setVisible('a', true, store)).toBe(false);
    expect(setLocked('a', false, store)).toBe(false);
    expect(renameLayer('a', 'a', store)).toBe(false);
    expect(renameLayer('a', '   ', store)).toBe(false);
    expect(current(store).history.canUndo).toBe(false);
    expect(current(store).doc.layers[0]!.name).toBe('a');
  });

  it('uses Show/Unlock labels for the inverse changes', () => {
    const store = setup();
    setVisible('a', false, store);
    setVisible('a', true, store);
    setLocked('a', true, store);
    setLocked('a', false, store);
    expect(current(store).history.undoLabels()).toEqual([
      'Hide Layer',
      'Show Layer',
      'Lock Layer',
      'Unlock Layer',
    ]);
  });

  it('keeps the selection when undoing a property change', () => {
    const store = setup();
    setVisible('a', false, store);
    selectLayer('d', store);
    undo(store);
    expect(current(store).doc.activeLayerId).toBe('d');
  });
});

/** Tree as nested ids, bottom -> top: `['a', ['g', ['b', 'c']], 'd']`. */
function shape(layers: readonly Layer[]): unknown[] {
  return layers.map((layer) =>
    layer.kind === 'group' ? [layer.id, shape(layer.children)] : layer.id,
  );
}

function select(store: AppStore, ids: string[], active = ids.at(-1)!) {
  const state = store.getState();
  const id = state.activeDocumentId!;
  const entry = state.documents[id]!;
  store.setState({
    documents: {
      ...state.documents,
      [id]: { ...entry, doc: { ...entry.doc, selectedLayerIds: ids, activeLayerId: active } },
    },
  });
}

function notices(): { list: string[]; stop(): void } {
  const list: string[] = [];
  const stop = subscribeLayerNotices((notice) => list.push(notice));
  return { list, stop: () => void stop() };
}

describe('addLayer', () => {
  it('adds a transparent document-sized layer above the active one and undoes it', () => {
    const store = setup();
    expect(nextLayerName(current(store).doc.layers)).toBe('Layer 1');
    expect(addLayer(store)).toBe(true);
    const entry = current(store);
    const added = entry.doc.layers[1] as PixelLayer;
    expect(added).toMatchObject({ name: 'Layer 1', kind: 'pixel', width: 1, height: 1 });
    expect(entry.doc.activeLayerId).toBe(added.id);
    expect(entry.doc.selectedLayerIds).toEqual([added.id]);
    const pixels = store.getState().bufferStore.get(added.buffer)!;
    expect([...pixels]).toEqual([0, 0, 0, 0]);
    expect(entry.history.undoLabels()).toEqual(['New Layer']);
    addLayer(store);
    expect(current(store).doc.layers[2]!.name).toBe('Layer 2');

    undo(store);
    undo(store);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['b', 'c']], 'd']);
    expect(current(store).doc.activeLayerId).toBe('a');
    expect(store.getState().bufferStore.has(added.buffer)).toBe(false);
    redo(store);
    expect(store.getState().bufferStore.get(added.buffer)).toBe(pixels);
    expect(current(store).doc.activeLayerId).toBe(added.id);
  });

  it("adds inside the active layer's group", () => {
    const store = setup();
    selectLayer('b', store);
    addLayer(store);
    const g = current(store).doc.layers[1] as GroupLayer;
    expect(g.children.map((layer) => layer.name)).toEqual(['b', 'Layer 1', 'c']);
  });
});

function openFramedPhoto(store: AppStore, path: string): string {
  const photo: PixelLayer = {
    ...pixel('photo'),
    framing: {
      source: { buffer: 'photo-source', width: 2, height: 1 },
      crop: { x: 0, y: 0, width: 1, height: 1 },
      panX: -0.25,
      panY: 0.5,
      zoom: 2,
    },
  };
  const doc: Document = {
    ...createDocument({ id: 'framed', name: 'Photo', width: 1, height: 1 }),
    layers: [group('photos', [photo])],
    activeLayerId: photo.id,
    selectedLayerIds: [photo.id],
  };
  const buffers = new Map([
    [photo.buffer, new Uint8ClampedArray([1, 2, 3, 4])],
    ['photo-source', new Uint8ClampedArray([8, 7, 6, 5, 4, 3, 2, 1])],
  ]);
  return openLoadedDocument({ doc, buffers, name: 'Photo', filePath: path }, store);
}

it('remaps framing source ids when opening a second copy and cleans up the first independently', () => {
  const store = setup();
  const firstId = openFramedPhoto(store, 'C:/photo.pvs');
  const firstGroup = current(store).doc.layers[0] as GroupLayer;
  const first = firstGroup.children[0] as PixelLayer;
  const secondId = openFramedPhoto(store, 'C:/photo-copy.pvs');
  const secondGroup = current(store).doc.layers[0] as GroupLayer;
  const second = secondGroup.children[0] as PixelLayer;
  const source = second.framing!.source.buffer;
  const buffers = store.getState().bufferStore;

  expect(secondId).not.toBe(firstId);
  expect(second.buffer).not.toBe(first.buffer);
  expect(source).not.toBe(first.framing!.source.buffer);
  expect(second.framing).toEqual({
    ...first.framing,
    source: { ...first.framing!.source, buffer: source },
  });
  const original = buffers.get(first.framing!.source.buffer);
  expect(buffers.get(source)).toEqual(original);
  expect(buffers.get(source)).not.toBe(original);

  closeDocument(firstId, store);
  expect(buffers.has(first.framing!.source.buffer)).toBe(false);
  expect(buffers.get(source)).toEqual(original);
});

describe('duplicateLayers', () => {
  it('copies the original photo pixels and framing independently of the display buffer', () => {
    const store = setup();
    openFramedPhoto(store, 'C:/photo.pvs');
    const original = (current(store).doc.layers[0] as GroupLayer).children[0] as PixelLayer;
    expect(duplicateLayers(store)).toBe(true);

    const copy = (current(store).doc.layers[0] as GroupLayer).children[1] as PixelLayer;
    const source = copy.framing!.source.buffer;
    const buffers = store.getState().bufferStore;
    expect(copy.buffer).not.toBe(original.buffer);
    expect(source).not.toBe(original.framing!.source.buffer);
    expect(copy.framing).toEqual({
      ...original.framing,
      source: { ...original.framing!.source, buffer: source },
    });
    const originalPixels = buffers.get(original.framing!.source.buffer);
    expect(buffers.get(source)).toEqual(originalPixels);
    expect(buffers.get(source)).not.toBe(originalPixels);

    undo(store);
    expect(store.getState().bufferStore.has(source)).toBe(false);
    redo(store);
    expect(store.getState().bufferStore.get(source)).toEqual(originalPixels);
  });

  it('copies each selected layer above itself with copied buffers and masks', () => {
    const store = setup();
    const state = current(store);
    const mask = { buffer: 'mask-a', enabled: true };
    store.getState().bufferStore.set('mask-a', new Uint8Array([7]));
    store.getState().bufferStore.set('buf-a', new Uint8ClampedArray([1, 2, 3, 4]));
    store.setState({
      documents: {
        ...store.getState().documents,
        [store.getState().activeDocumentId!]: {
          ...state,
          doc: {
            ...state.doc,
            layers: [{ ...state.doc.layers[0]!, mask, locked: true }, ...state.doc.layers.slice(1)],
          },
        },
      },
    });
    select(store, ['a', 'd'], 'a');
    expect(duplicateLayers(store)).toBe(true);
    const doc = current(store).doc;
    expect(doc.layers.map((layer) => layer.name)).toEqual(['a', 'a copy', 'g', 'd', 'd copy']);
    const copy = doc.layers[1] as PixelLayer;
    expect(copy.locked).toBe(true);
    expect(copy.buffer).not.toBe('buf-a');
    expect(copy.mask!.buffer).not.toBe('mask-a');
    const buffers = store.getState().bufferStore;
    expect([...buffers.get(copy.buffer)!]).toEqual([1, 2, 3, 4]);
    expect(buffers.get(copy.buffer)).not.toBe(buffers.get('buf-a'));
    expect([...buffers.get(copy.mask!.buffer)!]).toEqual([7]);
    expect(doc.selectedLayerIds).toEqual([copy.id, doc.layers[4]!.id]);
    expect(doc.activeLayerId).toBe(copy.id);
    expect(current(store).history.undoLabels()).toEqual(['Duplicate Layers']);

    undo(store);
    expect(current(store).doc.layers).toHaveLength(3);
    expect(store.getState().bufferStore.has(copy.buffer)).toBe(false);
    redo(store);
    expect(current(store).doc.layers).toHaveLength(5);
  });

  it('duplicates a group with its children under fresh ids', () => {
    const store = setup();
    select(store, ['g', 'b']);
    duplicateLayers(store);
    const doc = current(store).doc;
    const copy = doc.layers[2] as GroupLayer;
    expect(copy.name).toBe('g copy');
    expect(copy.children.map((layer) => layer.name)).toEqual(['b', 'c']);
    expect(copy.children.every((layer) => !['b', 'c'].includes(layer.id))).toBe(true);
    expect(doc.selectedLayerIds).toEqual([copy.id]);
  });
});

describe('deleteLayers', () => {
  it('removes the selected layers, keeping their buffers in the command for undo', () => {
    const store = setup();
    const pixels = store.getState().bufferStore.get('buf-d')!;
    select(store, ['d', 'b']);
    expect(deleteLayers(store)).toBe(true);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['c']]]);
    expect(store.getState().bufferStore.has('buf-d')).toBe(false);
    expect(store.getState().bufferStore.has('buf-b')).toBe(false);
    expect(current(store).history.undoLabels()).toEqual(['Delete Layers']);

    undo(store);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['b', 'c']], 'd']);
    expect(store.getState().bufferStore.get('buf-d')).toBe(pixels);
    expect(current(store).doc.selectedLayerIds).toEqual(['d', 'b']);
    redo(store);
    expect(store.getState().bufferStore.has('buf-d')).toBe(false);
  });

  it('refuses locked layers and deleting the last layer', () => {
    const store = setup();
    const seen = notices();
    setLocked('d', true, store);
    select(store, ['d']);
    expect(deleteLayers(store)).toBe(false);
    select(store, ['a', 'g', 'b']);
    expect(deleteLayers(store)).toBe(true);
    setLocked('d', false, store);
    select(store, ['d']);
    expect(deleteLayers(store)).toBe(false);
    seen.stop();
    expect(seen.list).toEqual(['LAYER LOCKED', 'CANNOT DELETE THE LAST LAYER']);
    expect(shape(current(store).doc.layers)).toEqual(['d']);
  });
});

describe('reorderLayer', () => {
  it('moves the selection above or below a target, keeping its order', () => {
    const store = setup();
    select(store, ['a', 'd']);
    expect(topSelectedLayers(current(store).doc).map((layer) => layer.id)).toEqual(['a', 'd']);
    expect(reorderLayer('c', 'above', store)).toBe(true);
    expect(shape(current(store).doc.layers)).toEqual([['g', ['b', 'c', 'a', 'd']]]);
    expect(current(store).history.undoLabels()).toEqual(['Move Layers']);
    undo(store);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['b', 'c']], 'd']);
    expect(reorderLayer('g', 'below', store)).toBe(true);
    expect(shape(current(store).doc.layers)).toEqual(['a', 'd', ['g', ['b', 'c']]]);
  });

  it('places layers next to a group target, never inside it', () => {
    const store = setup();
    selectLayer('a', store);
    reorderLayer('g', 'above', store);
    expect(shape(current(store).doc.layers)).toEqual([['g', ['b', 'c']], 'a', 'd']);
  });

  it('refuses no-op moves, moves onto itself and locked layers', () => {
    const store = setup();
    const seen = notices();
    selectLayer('d', store);
    expect(reorderLayer('g', 'above', store)).toBe(false);
    expect(reorderLayer('d', 'below', store)).toBe(false);
    select(store, ['g']);
    expect(reorderLayer('b', 'above', store)).toBe(false);
    setLocked('a', true, store);
    selectLayer('a', store);
    expect(reorderLayer('d', 'above', store)).toBe(false);
    seen.stop();
    expect(seen.list).toEqual(['LAYER LOCKED']);
    expect(current(store).history.undoLabels()).toEqual(['Lock Layer']);
  });
});

describe('arrangeLayers', () => {
  it('brings forward, sends backward, to front and to back within the parent', () => {
    const store = setup();
    selectLayer('a', store);
    arrangeLayers('forward', store);
    expect(shape(current(store).doc.layers)).toEqual([['g', ['b', 'c']], 'a', 'd']);
    arrangeLayers('front', store);
    expect(shape(current(store).doc.layers)).toEqual([['g', ['b', 'c']], 'd', 'a']);
    expect(arrangeLayers('front', store)).toBe(false);
    arrangeLayers('back', store);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['b', 'c']], 'd']);
    selectLayer('c', store);
    arrangeLayers('backward', store);
    expect(shape(current(store).doc.layers)).toEqual(['a', ['g', ['c', 'b']], 'd']);
    expect(current(store).history.undoLabels()).toEqual([
      'Move Layers',
      'Move Layers',
      'Move Layers',
      'Move Layers',
    ]);
  });

  it('moves a multi-selection as a block', () => {
    const store = setup();
    select(store, ['a', 'g']);
    arrangeLayers('forward', store);
    expect(shape(current(store).doc.layers)).toEqual(['d', 'a', ['g', ['b', 'c']]]);
  });
});

describe('opacity and blend mode', () => {
  it('previews live and commits one step per gesture for every selected layer', () => {
    const store = setup();
    select(store, ['a', 'd']);
    previewOpacity(0.8, store);
    previewOpacity(0.5, store);
    const live = current(store);
    expect(live.doc.layers[0]!.opacity).toBe(0.5);
    expect(live.history.canUndo).toBe(false);
    expect(live.dirty).toBe(false);
    expect(setOpacity(0.4, store)).toBe(true);
    const entry = current(store);
    expect(entry.history.undoLabels()).toEqual(['Opacity']);
    expect([entry.doc.layers[0]!.opacity, entry.doc.layers[2]!.opacity]).toEqual([0.4, 0.4]);
    undo(store);
    const reverted = current(store).doc.layers;
    expect([reverted[0]!.opacity, reverted[2]!.opacity]).toEqual([1, 1]);
    redo(store);
    expect(current(store).doc.layers[2]!.opacity).toBe(0.4);
  });

  it('previews blend modes on hover and restores them on cancel', () => {
    const store = setup();
    previewBlendMode('multiply', store);
    previewBlendMode('screen', store);
    expect(current(store).doc.layers[0]!.blendMode).toBe('screen');
    expect(cancelLayerPreview(store)).toBe(true);
    expect(current(store).doc.layers[0]!.blendMode).toBe('normal');
    previewBlendMode('overlay', store);
    expect(setBlendMode('overlay', store)).toBe(true);
    expect(current(store).history.undoLabels()).toEqual(['Blend Mode']);
    undo(store);
    expect(current(store).doc.layers[0]!.blendMode).toBe('normal');
    expect(setBlendMode('normal', store)).toBe(false);
  });

  it('applies Pass Through to groups only and refuses locked layers', () => {
    const store = setup();
    select(store, ['a', 'g']);
    setBlendMode('multiply', store);
    setBlendMode('pass-through', store);
    const doc = current(store).doc;
    expect(doc.layers[0]!.blendMode).toBe('multiply');
    expect(doc.layers[1]!.blendMode).toBe('pass-through');

    const seen = notices();
    setLocked('d', true, store);
    selectLayer('d', store);
    expect(previewOpacity(0.2, store)).toBe(false);
    expect(setOpacity(0.2, store)).toBe(false);
    expect(setBlendMode('screen', store)).toBe(false);
    seen.stop();
    expect(seen.list).toEqual(['LAYER LOCKED', 'LAYER LOCKED', 'LAYER LOCKED']);
    expect(current(store).doc.layers[2]).toMatchObject({ opacity: 1, blendMode: 'normal' });
  });
});
