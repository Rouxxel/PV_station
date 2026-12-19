import { beforeEach, describe, expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import type { Selection } from '../../core/document/types';
import { border, contract, expand, smooth } from '../../core/selection/morphology';
import { rasterizeRect } from '../../core/selection/rasterize';
import { combine, feather, invert, selectionFromAlpha } from '../../core/selection/selection';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { redo, undo } from './history';
import {
  activeSelection,
  applySelectionShape,
  canDeselect,
  canInvertSelection,
  canModifySelection,
  canReselect,
  canSelectAll,
  deselect,
  invertSelection,
  modifySelection,
  reselect,
  selectAll,
  setSelection,
} from './selection';

const W = 8;
const H = 6;

function setup(): AppStore {
  const store = createAppStore({ storage: null });
  const doc = createDocument({ name: 'T', width: W, height: H });
  openLoadedDocument({ doc, buffers: new Map(), name: 'T', filePath: 'C:/t.pvs' }, store);
  return store;
}

function entry(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

function rect(x: number, y: number, width: number, height: number): Selection {
  return selectionFromAlpha(
    W,
    H,
    rasterizeRect(W, H, { x, y, width, height }, { antiAlias: false }),
  );
}

describe('selection actions', () => {
  let store: AppStore;
  beforeEach(() => {
    store = setup();
  });

  it('sets a selection as one undoable step without marking the document dirty', () => {
    const shape = rect(1, 1, 3, 2);
    expect(setSelection(shape, 'Rectangular Marquee', store)).toBe(true);
    expect(entry(store).doc.selection).toBe(shape);
    expect(entry(store).dirty).toBe(false);
    expect(entry(store).history.undoLabel).toBe('Rectangular Marquee');
    expect(undo(store)).toBe(true);
    expect(entry(store).doc.selection).toBeNull();
    expect(entry(store).dirty).toBe(false);
    expect(redo(store)).toBe(true);
    expect(entry(store).doc.selection).toBe(shape);
    expect(entry(store).dirty).toBe(false);
  });

  it('stores an empty result as no selection and ignores no-op changes', () => {
    expect(setSelection(rect(0, 0, 0, 0), 'X', store)).toBe(false);
    expect(entry(store).history.undoCount).toBe(0);
    expect(setSelection(selectionFromAlpha(4, 4, new Uint8Array(16).fill(255)), 'X', store)).toBe(
      false,
    );
  });

  it('combines shapes with the selection modes and feathers the shape first', () => {
    const a = rect(0, 0, 4, 4);
    const b = rect(2, 2, 4, 4);
    applySelectionShape(a, 'new', 0, 'M', store);
    applySelectionShape(b, 'add', 0, 'M', store);
    expect(entry(store).doc.selection!.alpha).toEqual(combine(a, b, 'add').alpha);
    applySelectionShape(b, 'new', 0, 'M', store);
    applySelectionShape(a, 'subtract', 0, 'M', store);
    expect(entry(store).doc.selection!.alpha).toEqual(combine(b, a, 'subtract').alpha);
    applySelectionShape(b, 'new', 0, 'M', store);
    applySelectionShape(a, 'intersect', 0, 'M', store);
    expect(entry(store).doc.selection!.alpha).toEqual(combine(b, a, 'intersect').alpha);
    applySelectionShape(a, 'new', 2, 'M', store);
    expect(entry(store).doc.selection!.alpha).toEqual(feather(a, 2).alpha);
  });

  it('selects all, deselects, reselects and inverts, each undoable', () => {
    expect(canSelectAll(store.getState())).toBe(true);
    expect(canDeselect(store.getState())).toBe(false);
    expect(canInvertSelection(store.getState())).toBe(false);
    expect(selectAll(store)).toBe(true);
    expect(entry(store).doc.selection!.alpha.every((v) => v === 255)).toBe(true);
    expect(entry(store).history.undoLabel).toBe('Select All');

    const shape = rect(1, 1, 2, 2);
    setSelection(shape, 'M', store);
    expect(canReselect(store.getState())).toBe(false);
    expect(deselect(store)).toBe(true);
    expect(entry(store).doc.selection).toBeNull();
    expect(deselect(store)).toBe(false);
    expect(canReselect(store.getState())).toBe(true);
    expect(reselect(store)).toBe(true);
    expect(entry(store).doc.selection).toBe(shape);
    expect(entry(store).history.undoLabel).toBe('Reselect');

    expect(invertSelection(store)).toBe(true);
    expect(entry(store).doc.selection!.alpha).toEqual(invert(shape).alpha);
    expect(entry(store).history.undoLabel).toBe('Inverse');
    undo(store);
    expect(entry(store).doc.selection).toBe(shape);
    undo(store);
    expect(entry(store).doc.selection).toBeNull();
    undo(store);
    expect(entry(store).doc.selection).toBe(shape);
  });

  it('activeSelection ignores empty or mis-sized selections', () => {
    const doc = entry(store).doc;
    expect(activeSelection(doc)).toBeNull();
    expect(activeSelection({ ...doc, selection: rect(0, 0, 0, 0) })).toBeNull();
    expect(activeSelection({ ...doc, selection: rect(0, 0, 2, 2) })).not.toBeNull();
  });

  it('modifies the selection with morphology / feather as one undoable step per command', () => {
    const shape = rect(2, 2, 3, 2);
    expect(canModifySelection(store.getState())).toBe(false);
    expect(modifySelection('expand', 1, store)).toBe(false);
    setSelection(shape, 'M', store);
    expect(canModifySelection(store.getState())).toBe(true);

    const cases = [
      ['expand', 2, 'Expand Selection', expand(shape.alpha, W, H, 2)],
      ['contract', 1, 'Contract Selection', contract(shape.alpha, W, H, 1)],
      ['smooth', 1, 'Smooth Selection', smooth(shape.alpha, W, H, 1)],
      ['border', 2, 'Border Selection', border(shape.alpha, W, H, 2)],
      ['feather', 1.5, 'Feather Selection', feather(shape, 1.5).alpha],
    ] as const;
    for (const [kind, amount, label, expected] of cases) {
      expect(modifySelection(kind, amount, store)).toBe(true);
      // An empty result is stored as no selection.
      const after = entry(store).doc.selection;
      expect(after ? [...after.alpha] : new Array<number>(W * H).fill(0)).toEqual([...expected]);
      expect(entry(store).history.undoLabel).toBe(label);
      expect(undo(store)).toBe(true);
      expect(entry(store).doc.selection).toBe(shape);
      expect(redo(store)).toBe(true);
      expect(undo(store)).toBe(true);
    }
  });

  it('clamps modify amounts to the PRD ranges and ignores invalid amounts', () => {
    const shape = rect(3, 2, 2, 2);
    setSelection(shape, 'M', store);
    expect(modifySelection('expand', Number.NaN, store)).toBe(false);
    expect(modifySelection('expand', 500, store)).toBe(true);
    // Selections are not saved: a modify step does not mark the document dirty.
    expect(entry(store).dirty).toBe(false);
    expect([...entry(store).doc.selection!.alpha]).toEqual([...expand(shape.alpha, W, H, 100)]);
    undo(store);
    // Feather 0 changes nothing: no step is recorded.
    const count = entry(store).history.undoCount;
    expect(modifySelection('feather', 0, store)).toBe(false);
    expect(entry(store).history.undoCount).toBe(count);
  });
});
