import { describe, expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import type { Document, GroupLayer, Layer, PixelLayer } from '../../core/document/types';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { redo, undo } from './history';
import {
  layerRows,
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
