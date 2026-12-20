import { describe, expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import type { Rect } from '../../core/document/types';
import { selectionFromAlpha } from '../../core/selection/selection';
import type { StrokeParams, StrokeReadback, StrokeRenderer } from '../../tools/types';
import { createAppStore, type AppStore } from '../store';
import { activateDocument, closeDocument, openLoadedDocument } from './documents';
import { redo, undo } from './history';
import {
  applyGradient,
  canFill,
  canStroke,
  fillRegion,
  fillSelection,
  strokeSelection,
} from './fill';
import { beginStroke, endStroke, strokeTo, type StrokeBrush } from './paint';
import {
  applySelectionShape,
  canDeselect,
  canInvertSelection,
  canModifySelection,
  canReselect,
  commitQuickMaskStroke,
  deselect,
  ENTER_QUICK_MASK_LABEL,
  enterQuickMask,
  EXIT_QUICK_MASK_LABEL,
  exitQuickMask,
  invertSelection,
  isQuickMask,
  isQuickMaskState,
  QUICK_MASK_BUFFER_ID,
  quickMaskAlpha,
  quickMaskBuffer,
  modifySelection,
  reselect,
  selectAll,
  setSelection,
  toggleQuickMask,
} from './selection';

const W = 8;
const H = 6;

function open(store: AppStore, name = 'T'): string {
  const doc = createDocument({ name, width: W, height: H });
  return openLoadedDocument({ doc, buffers: new Map(), name, filePath: `C:/${name}.pvs` }, store);
}

function setup(): AppStore {
  const store = createAppStore({ storage: null });
  open(store);
  return store;
}

function entry(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

/** A buffer equal to `base` with `rect` set to `value`. */
function painted(base: Uint8Array, rect: Rect, value: number): Uint8Array {
  const out = base.slice();
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    out.fill(value, y * W + rect.x, y * W + rect.x + rect.width);
  }
  return out;
}

const RECT: Rect = { x: 2, y: 1, width: 3, height: 2 };

describe('Quick Mask actions', () => {
  it('enters with no selection as an all-masked buffer, as an undoable clean step', () => {
    const store = setup();
    expect(isQuickMask(store)).toBe(false);
    expect(enterQuickMask(store)).toBe(true);
    expect(isQuickMask(store)).toBe(true);
    expect(isQuickMaskState(store.getState())).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(new Array(W * H).fill(0));
    expect(quickMaskBuffer(store)?.id).toBe(QUICK_MASK_BUFFER_ID);
    expect(entry(store).history.undoLabel).toBe(ENTER_QUICK_MASK_LABEL);
    expect(entry(store).dirty).toBe(false);
    expect(enterQuickMask(store)).toBe(false);
    expect(undo(store)).toBe(true);
    expect(isQuickMask(store)).toBe(false);
    expect(redo(store)).toBe(true);
    expect(isQuickMask(store)).toBe(true);
  });

  it('starts from the current selection', () => {
    const store = setup();
    const alpha = new Uint8Array(W * H);
    alpha[3] = 200;
    setSelection(selectionFromAlpha(W, H, alpha), 'Set Selection', store);
    enterQuickMask(store);
    expect(quickMaskAlpha(store)![3]).toBe(200);
  });

  it('paints, exits to the selection and undoes each step without marking dirty', () => {
    const store = setup();
    enterQuickMask(store);
    const before = quickMaskAlpha(store)!;
    const after = painted(before, RECT, 255);
    expect(commitQuickMaskStroke('Brush', RECT, before, after, store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual([...after]);
    // A stale before state records nothing.
    expect(commitQuickMaskStroke('Brush', RECT, before, after, store)).toBe(false);

    expect(exitQuickMask(store)).toBe(true);
    expect(isQuickMask(store)).toBe(false);
    const selection = entry(store).doc.selection!;
    expect(selection.bounds).toEqual(RECT);
    expect([...selection.alpha]).toEqual([...after]);
    expect(entry(store).history.undoLabel).toBe(EXIT_QUICK_MASK_LABEL);
    expect(entry(store).dirty).toBe(false);

    undo(store);
    expect(isQuickMask(store)).toBe(true);
    expect(entry(store).doc.selection).toBeNull();
    undo(store);
    expect([...quickMaskAlpha(store)!]).toEqual(new Array(W * H).fill(0));
    redo(store);
    redo(store);
    expect(entry(store).doc.selection?.bounds).toEqual(RECT);
    expect(entry(store).dirty).toBe(false);
  });

  it('exiting an all-masked buffer leaves no selection', () => {
    const store = setup();
    setSelection(selectionFromAlpha(W, H, new Uint8Array(W * H).fill(255)), 'All', store);
    toggleQuickMask(store);
    const before = quickMaskAlpha(store)!;
    commitQuickMaskStroke(
      'Eraser',
      { x: 0, y: 0, width: W, height: H },
      before,
      new Uint8Array(W * H),
      store,
    );
    expect(toggleQuickMask(store)).toBe(true);
    expect(entry(store).doc.selection).toBeNull();
  });

  it('keeps Quick Mask per document and drops it when the document closes', () => {
    const store = createAppStore({ storage: null });
    const a = open(store, 'A');
    enterQuickMask(store);
    const b = open(store, 'B');
    expect(isQuickMask(store)).toBe(false);
    activateDocument(a, store);
    expect(isQuickMask(store)).toBe(true);
    closeDocument(a, store);
    activateDocument(b, store);
    expect(isQuickMask(store)).toBe(false);
  });
});

/** Stroke session stand-in: the stroke turns `RECT` of the target to `value`. */
class FakeStrokes implements StrokeRenderer {
  bufferId: string | null = null;
  params: StrokeParams | null = null;
  constructor(private readonly value: number) {}
  beginStroke(bufferId: string, params: StrokeParams): boolean {
    this.bufferId = bufferId;
    this.params = params;
    return true;
  }
  addStrokeDabs(): void {}
  endStroke(): StrokeReadback | null {
    return { rect: RECT, pixels: new Uint8Array(RECT.width * RECT.height).fill(this.value) };
  }
  cancelStroke(): void {}
}

const BRUSH: StrokeBrush = {
  size: 2,
  hardness: 1,
  opacity: 1,
  flow: 1,
  pressureSize: false,
  pressureOpacity: false,
};

describe('painting in Quick Mask', () => {
  it('targets the Quick Mask buffer, unclipped by the selection, as a clean step', async () => {
    const store = setup();
    const alpha = new Uint8Array(W * H);
    alpha[0] = 255;
    setSelection(selectionFromAlpha(W, H, alpha), 'Set Selection', store);
    enterQuickMask(store);
    const renderer = new FakeStrokes(255);
    expect(
      beginStroke({ renderer, mode: 'paint', brush: BRUSH, color: [255, 255, 255], store }),
    ).toBe(true);
    expect(renderer.bufferId).toBe(QUICK_MASK_BUFFER_ID);
    expect(renderer.params?.clip).toBeUndefined();
    strokeTo([{ x: 3, y: 2, pressure: 1 }]);
    expect(await endStroke()).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual([...painted(alpha, RECT, 255)]);
    expect(entry(store).history.undoLabel).toBe('Brush');
    expect(entry(store).dirty).toBe(false);
  });

  it('paints even without layers', async () => {
    const store = setup();
    expect(entry(store).doc.activeLayerId).toBeNull();
    const renderer = new FakeStrokes(0);
    expect(beginStroke({ renderer, mode: 'erase', brush: BRUSH, color: [0, 0, 0], store })).toBe(
      false,
    );
    enterQuickMask(store);
    expect(beginStroke({ renderer, mode: 'erase', brush: BRUSH, color: [0, 0, 0], store })).toBe(
      true,
    );
    // Painting black over black changes nothing: no step.
    expect(await endStroke()).toBe(false);
  });
});

describe('selection commands in Quick Mask', () => {
  it('edit the Quick Mask buffer, one clean step each, and exit as the selection', () => {
    const store = setup();
    enterQuickMask(store);
    const all = new Array(W * H).fill(255);
    const none = new Array(W * H).fill(0);
    expect(canDeselect(store.getState())).toBe(false);
    expect(canInvertSelection(store.getState())).toBe(true);
    expect(canModifySelection(store.getState())).toBe(false);

    expect(selectAll(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(all);
    expect(entry(store).history.undoLabel).toBe('Select All');
    expect(entry(store).doc.selection).toBeNull();
    expect(isQuickMask(store)).toBe(true);
    // Nothing changes: no step.
    expect(selectAll(store)).toBe(false);

    expect(deselect(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(none);
    expect(canReselect(store.getState())).toBe(true);
    expect(reselect(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(all);
    expect(invertSelection(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(none);
    expect(invertSelection(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(all);

    const shape = selectionFromAlpha(W, H, painted(new Uint8Array(W * H), RECT, 255));
    expect(applySelectionShape(shape, 'new', 0, 'Rectangular Marquee', store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual([...shape.alpha]);
    expect(applySelectionShape(shape, 'subtract', 0, 'Rectangular Marquee', store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(none);
    expect(applySelectionShape(shape, 'add', 0, 'Rectangular Marquee', store)).toBe(true);
    expect(modifySelection('expand', 1, store)).toBe(true);
    expect(entry(store).history.undoLabel).toBe('Expand Selection');
    const expanded = selectionFromAlpha(W, H, quickMaskAlpha(store)!);
    expect(expanded.bounds).toEqual({ x: 1, y: 0, width: 5, height: 4 });
    expect(entry(store).dirty).toBe(false);

    expect(undo(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual([...shape.alpha]);
    expect(redo(store)).toBe(true);

    selectAll(store);
    expect(exitQuickMask(store)).toBe(true);
    expect(entry(store).doc.selection?.bounds).toEqual({ x: 0, y: 0, width: W, height: H });
    expect(entry(store).dirty).toBe(false);
  });
});

describe('Fill and Gradient in Quick Mask', () => {
  it('paint grey levels into the whole buffer as clean steps; Stroke and the bucket refuse', async () => {
    const store = setup();
    const alpha = new Uint8Array(W * H);
    alpha[0] = 255;
    setSelection(selectionFromAlpha(W, H, alpha), 'Set Selection', store);
    expect(canFill(store.getState())).toBe(false);
    enterQuickMask(store);
    expect(canFill(store.getState())).toBe(true);
    expect(canStroke(store.getState())).toBe(false);

    // No selection clip: the whole buffer turns 50 % grey.
    expect(
      await fillSelection({ contents: 'grey', opacity: 1, blendMode: 'normal' }, store, null),
    ).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(new Array(W * H).fill(128));
    expect(entry(store).history.undoLabel).toBe('Fill');
    expect(entry(store).dirty).toBe(false);

    const everything = new Uint8Array(W * H).fill(255);
    expect(
      await fillRegion(
        'Paint Bucket',
        everything,
        { color: [255, 255, 255], opacity: 1, blendMode: 'normal' },
        store,
        null,
      ),
    ).toBe(false);
    expect(
      await strokeSelection(
        { width: 1, location: 'inside', color: '#ffffff', opacity: 1, blendMode: 'normal' },
        store,
        null,
      ),
    ).toBe(false);

    // Black (fg) → white (bg) from left to right.
    expect(
      await applyGradient(
        {
          shape: 'linear',
          colors: 'fg-bg',
          reverse: false,
          start: { x: 0, y: 0 },
          end: { x: W, y: 0 },
          opacity: 1,
          blendMode: 'normal',
        },
        store,
        null,
      ),
    ).toBe(true);
    expect(entry(store).history.undoLabel).toBe('Gradient');
    const ramp = quickMaskAlpha(store)!;
    for (let x = 1; x < W; x++) expect(ramp[x]!).toBeGreaterThan(ramp[x - 1]!);
    for (let y = 1; y < H; y++) expect(ramp[y * W + 3]).toBe(ramp[3]);

    expect(exitQuickMask(store)).toBe(true);
    expect([...entry(store).doc.selection!.alpha]).toEqual([...ramp]);
    expect(entry(store).dirty).toBe(false);
    expect(undo(store)).toBe(true);
    expect(undo(store)).toBe(true);
    expect([...quickMaskAlpha(store)!]).toEqual(new Array(W * H).fill(128));
  });
});
