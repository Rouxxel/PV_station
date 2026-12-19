import { afterEach, describe, expect, it } from 'vitest';
import { createDocument, findLayer } from '../../core/document/ops';
import type { Document, PixelLayer } from '../../core/document/types';
import { selectionFromAlpha } from '../../core/selection/selection';
import { dragDelta, nudgeDelta, tool } from '../../tools/move';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { commit, historySettled, redo, undo } from './history';
import { subscribeLayerNotices } from './layers';
import {
  beginMove,
  cancelMove,
  commitMove,
  endMove,
  isMoving,
  moveMode,
  moveTo,
  nudge,
  shiftSelection,
} from './move';

const D = 10;

function layer(patch: Partial<PixelLayer> = {}): PixelLayer {
  return {
    id: 'L',
    kind: 'pixel',
    name: 'Layer',
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: 'buf-L',
    width: D,
    height: D,
    offsetX: 0,
    offsetY: 0,
    ...patch,
  };
}

/** A D×D layer with pixel (x, y) = [x * 10, y * 10, 7, 255]. */
function pattern(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(D * D * 4);
  for (let y = 0; y < D; y++) {
    for (let x = 0; x < D; x++) data.set([x * 10, y * 10, 7, 255], (y * D + x) * 4);
  }
  return data;
}

function setup(patch: Partial<PixelLayer> = {}, selection?: Uint8Array): AppStore {
  const store = createAppStore({ storage: null });
  const l = layer(patch);
  const doc: Document = {
    ...createDocument({ name: 'T', width: D, height: D }),
    layers: [l],
    activeLayerId: l.id,
    selectedLayerIds: [l.id],
    selection: selection ? selectionFromAlpha(D, D, selection) : null,
  };
  openLoadedDocument(
    { doc, name: 'T', filePath: 'C:/t.pvs', buffers: new Map([[l.buffer, pattern()]]) },
    store,
  );
  return store;
}

function doc(store: AppStore): Document {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!.doc;
}

function active(store: AppStore): PixelLayer {
  return findLayer(doc(store).layers, 'L') as PixelLayer;
}

function buffer(store: AppStore): Uint8ClampedArray {
  return store.getState().bufferStore.get('buf-L') as Uint8ClampedArray;
}

function px(data: ArrayLike<number>, x: number, y: number): number[] {
  return Array.from({ length: 4 }, (_, c) => data[(y * D + x) * 4 + c]!);
}

function rectSelection(x0: number, y0: number, x1: number, y1: number, value = 255): Uint8Array {
  const alpha = new Uint8Array(D * D);
  for (let y = y0; y < y1; y++) alpha.fill(value, y * D + x0, y * D + x1);
  return alpha;
}

function entryOf(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

function dirty(store: AppStore): boolean {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!.dirty;
}

afterEach(() => cancelMove());

describe('moving a layer', () => {
  it('previews the offset, commits one Move step and undoes it', async () => {
    const store = setup();
    expect(moveMode(doc(store))).toBe('layer');
    expect(beginMove(store)).toBe(true);
    moveTo(3.4, -1.6);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([3, -2]);
    expect(dirty(store)).toBe(false);
    moveTo(5, 2);
    expect(await endMove()).toBe(true);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([5, 2]);
    const entry = store.getState().documents[store.getState().activeDocumentId!]!;
    expect(entry.history.undoLabel).toBe('Move');
    expect(entry.dirty).toBe(true);
    expect(undo(store)).toBe(true);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([0, 0]);
    expect(redo(store)).toBe(true);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([5, 2]);
  });

  it('records nothing for a zero move and restores on cancel', async () => {
    const store = setup();
    beginMove(store);
    moveTo(4, 4);
    moveTo(0, 0);
    expect(await endMove()).toBe(false);
    beginMove(store);
    moveTo(4, 4);
    cancelMove();
    expect(isMoving()).toBe(false);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([0, 0]);
    expect(doc(store).layers[0]).toBe(active(store));
    const entry = store.getState().documents[store.getState().activeDocumentId!]!;
    expect(entry.history.canUndo).toBe(false);
  });

  it('refuses locked (with a notice), hidden and missing layers', () => {
    const notices: string[] = [];
    const unsubscribe = subscribeLayerNotices((notice) => notices.push(notice));
    try {
      expect(beginMove(setup({ locked: true }))).toBe(false);
      expect(notices).toEqual(['LAYER LOCKED']);
      expect(beginMove(setup({ visible: false }))).toBe(false);
      expect(moveMode(doc(setup({ visible: false })))).toBeNull();
      expect(beginMove(createAppStore({ storage: null }))).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('nudges by whole pixels, one step each', async () => {
    const store = setup();
    expect(await nudge(1, 0, store)).toBe(true);
    expect(await nudge(0, -10, store)).toBe(true);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([1, -10]);
    expect(undo(store)).toBe(true);
    expect([active(store).offsetX, active(store).offsetY]).toEqual([1, 0]);
  });
});

describe('moving selected pixels', () => {
  it('lifts the selection, leaves transparency and places the pixels at the offset', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    expect(moveMode(doc(store))).toBe('pixels');
    expect(beginMove(store)).toBe(true);
    moveTo(4, 2);
    // Preview: buffer replaced, selection follows, no history yet.
    expect(buffer(store)).not.toBe(original);
    expect(doc(store).selection?.bounds).toEqual({ x: 5, y: 3, width: 2, height: 2 });
    expect(await endMove()).toBe(true);
    // The gesture ends; the pixels float until committed.
    expect(entryOf(store).history.canUndo).toBe(false);
    expect(await commitMove()).toBe(true);
    await historySettled();
    const after = buffer(store);
    expect(px(after, 1, 1)).toEqual([0, 0, 0, 0]);
    expect(px(after, 2, 2)).toEqual([0, 0, 0, 0]);
    expect(px(after, 5, 3)).toEqual([10, 10, 7, 255]);
    expect(px(after, 6, 4)).toEqual([20, 20, 7, 255]);
    expect(px(after, 0, 0)).toEqual([0, 0, 7, 255]);
    expect(doc(store).selection?.bounds).toEqual({ x: 5, y: 3, width: 2, height: 2 });
    const entry = store.getState().documents[store.getState().activeDocumentId!]!;
    expect(entry.history.undoLabel).toBe('Move Selection');

    expect(undo(store)).toBe(true);
    expect(Array.from(buffer(store))).toEqual(Array.from(original));
    expect(doc(store).selection?.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(redo(store)).toBe(true);
    expect(Array.from(buffer(store))).toEqual(Array.from(after));
  });

  it('splits partial coverage between the source and the moved copy', async () => {
    const store = setup({}, rectSelection(0, 0, 1, 1, 102)); // 40 %
    beginMove(store);
    moveTo(2, 0);
    expect(await endMove()).toBe(true);
    expect(await commitMove()).toBe(true);
    const after = buffer(store);
    expect(px(after, 0, 0)).toEqual([0, 0, 7, 153]);
    // 40 % red-free copy over opaque (20, 0, 7): alpha stays 255, colour mixes.
    expect(px(after, 2, 0)).toEqual([12, 0, 7, 255]);
  });

  it('works in the layer space of an offset layer and clips pixels moved off it', async () => {
    const store = setup({ offsetX: 2, offsetY: 0 }, rectSelection(2, 0, 4, 1));
    beginMove(store);
    moveTo(-5, 0);
    expect(await endMove()).toBe(true);
    expect(await commitMove()).toBe(true);
    const after = buffer(store);
    // Layer columns 0..1 (document 2..3) lifted; moved to layer -5..-4 = off the buffer.
    expect(px(after, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(px(after, 1, 0)).toEqual([0, 0, 0, 0]);
    expect(px(after, 2, 0)).toEqual([20, 0, 7, 255]);
    // The selection is clipped at the document edge.
    expect(doc(store).selection).toBeNull();
  });

  it('restores the buffer and selection on cancel', () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    const selection = doc(store).selection;
    beginMove(store);
    moveTo(3, 3);
    cancelMove();
    expect(buffer(store)).toBe(original);
    expect(doc(store).selection).toBe(selection);
  });

  it('nudges selected pixels', async () => {
    const store = setup({}, rectSelection(0, 0, 1, 1));
    expect(await nudge(1, 0, store)).toBe(true);
    expect(await nudge(1, 0, store)).toBe(true);
    expect(px(buffer(store), 2, 0)).toEqual([0, 0, 7, 255]);
    expect(px(buffer(store), 0, 0)).toEqual([0, 0, 0, 0]);
    expect(doc(store).selection?.bounds).toEqual({ x: 2, y: 0, width: 1, height: 1 });
  });
});

describe('floating selected pixels', () => {
  function history(store: AppStore) {
    return store.getState().documents[store.getState().activeDocumentId!]!.history;
  }

  it('keeps pixels covered by one nudge intact when the next nudge moves away', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = Array.from(buffer(store));
    expect(await nudge(1, 0, store)).toBe(true);
    expect(await nudge(-1, 0, store)).toBe(true);
    await historySettled();
    // Column 3 was covered by the first nudge only: it shows its own pixels again.
    expect(px(buffer(store), 3, 1)).toEqual(px(original, 3, 1));
    expect(px(buffer(store), 3, 2)).toEqual(px(original, 3, 2));
    expect(Array.from(buffer(store))).toEqual(original);
    // Back at its origin the float commits to nothing.
    expect(await commitMove()).toBe(false);
    expect(Array.from(buffer(store))).toEqual(original);
    expect(history(store).canUndo).toBe(false);
  });

  it('records a float of several nudges and drags as one undo step', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    const selection = doc(store).selection;
    await nudge(1, 0, store);
    await nudge(1, 0, store);
    expect(beginMove(store)).toBe(true);
    moveTo(0, 2);
    expect(await endMove()).toBe(true);
    await nudge(-1, 0, store);
    await historySettled();
    expect(history(store).canUndo).toBe(false);
    expect(isMoving()).toBe(true);
    expect(await commitMove()).toBe(true);
    await historySettled();
    expect(isMoving()).toBe(false);
    const after = buffer(store);
    // Net offset (1, 2): columns 1..2, rows 1..2 land on columns 2..3, rows 3..4.
    expect(px(after, 1, 1)).toEqual([0, 0, 0, 0]);
    expect(px(after, 2, 3)).toEqual(px(original, 1, 1));
    expect(px(after, 3, 4)).toEqual(px(original, 2, 2));
    // Covered by intermediate positions only: untouched.
    expect(px(after, 4, 1)).toEqual(px(original, 4, 1));
    expect(px(after, 3, 1)).toEqual(px(original, 3, 1));
    expect(doc(store).selection?.bounds).toEqual({ x: 2, y: 3, width: 2, height: 2 });
    expect(history(store).undoLabel).toBe('Move Selection');

    expect(undo(store)).toBe(true);
    expect(Array.from(buffer(store))).toEqual(Array.from(original));
    expect(doc(store).selection?.bounds).toEqual(selection?.bounds);
    expect(history(store).canUndo).toBe(false);
  });

  it('cancel restores the original pixels and selection without history', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    const selection = doc(store).selection;
    await nudge(1, 0, store);
    await nudge(0, 1, store);
    beginMove(store);
    moveTo(2, 2);
    cancelMove();
    await historySettled();
    expect(isMoving()).toBe(false);
    expect(buffer(store)).toBe(original);
    expect(doc(store).selection).toBe(selection);
    expect(history(store).canUndo).toBe(false);
  });

  it('commits the float when the move tool is switched away', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    await nudge(2, 0, store);
    await nudge(0, 1, store);
    await historySettled();
    expect(history(store).canUndo).toBe(false);
    tool.onDeactivate?.({ store } as never);
    await historySettled();
    expect(history(store).undoLabel).toBe('Move Selection');
    expect(px(buffer(store), 3, 2)).toEqual(px(original, 1, 1));
    expect(undo(store)).toBe(true);
    expect(Array.from(buffer(store))).toEqual(Array.from(original));
    expect(history(store).canUndo).toBe(false);
  });

  it('commits before a forwarded shortcut such as Ctrl+Z, which then undoes the move', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    await nudge(3, 0, store);
    await nudge(0, 2, store);
    const key = { type: 'keydown', key: 'z', ctrlKey: true, altKey: false, metaKey: false };
    const consumed = tool.onKey?.(key as KeyboardEvent, { actions: { store } } as never);
    expect(consumed).toBe(false);
    expect(isMoving()).toBe(false);
    expect(undo(store)).toBe(true);
    await historySettled();
    expect(Array.from(buffer(store))).toEqual(Array.from(original));
    expect(history(store).canUndo).toBe(false);
  });

  it('commits the float when the document changes outside the move module', async () => {
    const store = setup({}, rectSelection(1, 1, 3, 3));
    const original = buffer(store);
    await nudge(2, 0, store);
    await historySettled();
    expect(history(store).canUndo).toBe(false);
    commit(
      {
        label: 'Rename',
        bytes: 0,
        apply: (d) => ({ ...d, name: 'Renamed' }),
        revert: (d) => ({ ...d, name: 'T' }),
      },
      store,
    );
    // The float settles on the next microtask, after the outside change has landed.
    await Promise.resolve();
    await historySettled();
    expect(isMoving()).toBe(false);
    expect(doc(store).name).toBe('Renamed');
    expect(history(store).undoLabel).toBe('Move Selection');
    expect(px(buffer(store), 3, 1)).toEqual(px(original, 1, 1));
    expect(undo(store)).toBe(true);
    expect(Array.from(buffer(store))).toEqual(Array.from(original));
    expect(history(store).undoLabel).toBe('Rename');
  });
});

describe('move helpers', () => {
  it('shifts selections and drops coverage moved off the document', () => {
    const selection = selectionFromAlpha(D, D, rectSelection(0, 0, 2, 2));
    expect(shiftSelection(selection, 0, 0)).toBe(selection);
    expect(shiftSelection(selection, 9, 9).bounds).toEqual({ x: 9, y: 9, width: 1, height: 1 });
    expect(shiftSelection(selection, -1, 0).bounds).toEqual({ x: 0, y: 0, width: 1, height: 2 });
  });

  it('maps arrow keys to nudges and Shift-constrains drags', () => {
    expect(nudgeDelta('ArrowLeft', false)).toEqual([-1, 0]);
    expect(nudgeDelta('ArrowDown', true)).toEqual([0, 10]);
    expect(nudgeDelta('a', false)).toBeNull();
    expect(dragDelta(5, 2, true)).toEqual([5, 0]);
    expect(dragDelta(1, -3, true)).toEqual([0, -3]);
    expect(dragDelta(1, -3, false)).toEqual([1, -3]);
  });
});
