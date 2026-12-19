import { beforeEach, describe, expect, it } from 'vitest';
import { createDocument, findLayer } from '../../core/document/ops';
import type { Document, PixelLayer } from '../../core/document/types';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { redo, undo } from './history';
import { selectLayer } from './layers';
import {
  addMask,
  applyMask,
  bakeMask,
  canAddMaskFromSelection,
  deleteMask,
  getPaintTarget,
  invertMask,
  isMaskViewActive,
  maskViewBuffer,
  resetMaskUi,
  setMaskEnabled,
  setPaintTarget,
  toggleMaskView,
} from './masks';
import { resolveTarget } from './paint';

const W = 2;
const H = 2;

function pixel(id: string, locked = false): PixelLayer {
  return {
    id,
    kind: 'pixel',
    name: id,
    visible: true,
    locked,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: `buf-${id}`,
    width: W,
    height: H,
    offsetX: 0,
    offsetY: 0,
  };
}

function setup(): AppStore {
  const store = createAppStore({ storage: null });
  const doc: Document = {
    ...createDocument({ name: 'T', width: W, height: H }),
    layers: [pixel('a'), pixel('b'), pixel('locked', true)],
    activeLayerId: 'a',
    selectedLayerIds: ['a'],
  };
  const fill = new Uint8ClampedArray(W * H * 4).fill(200);
  const buffers = new Map(['a', 'b', 'locked'].map((id) => [`buf-${id}`, fill.slice()]));
  openLoadedDocument({ doc, buffers, name: 'T', filePath: 'C:/t.pvs' }, store);
  return store;
}

function doc(store: AppStore): Document {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!.doc;
}

function docId(store: AppStore): string {
  return store.getState().activeDocumentId!;
}

function layer(store: AppStore, id = 'a') {
  return findLayer(doc(store).layers, id)!;
}

function maskPixels(store: AppStore, id = 'a'): number[] {
  return [...store.getState().bufferStore.get(layer(store, id).mask!.buffer)!];
}

beforeEach(() => resetMaskUi());

describe('mask commands', () => {
  it('Reveal All / Hide All add a white / black mask, target it and undo cleanly', () => {
    const store = setup();
    expect(addMask('reveal', store)).toBe(true);
    expect(maskPixels(store)).toEqual([255, 255, 255, 255]);
    expect(layer(store).mask!.enabled).toBe(true);
    expect(getPaintTarget(docId(store), doc(store))).toBe('mask');
    const buffer = layer(store).mask!.buffer;

    expect(undo(store)).toBe(true);
    expect(layer(store).mask).toBeNull();
    expect(store.getState().bufferStore.has(buffer)).toBe(false);
    expect(getPaintTarget(docId(store), doc(store))).toBe('layer');
    expect(redo(store)).toBe(true);
    expect(maskPixels(store)).toEqual([255, 255, 255, 255]);

    expect(addMask('hide', store)).toBe(false); // already has one
    selectLayer('b', store);
    expect(addMask('hide', store)).toBe(true);
    expect(maskPixels(store, 'b')).toEqual([0, 0, 0, 0]);
  });

  it('refuses locked layers and From Selection without a selection', () => {
    const store = setup();
    expect(canAddMaskFromSelection(doc(store))).toBe(false);
    expect(addMask('selection', store)).toBe(false);
    selectLayer('locked', store);
    expect(addMask('reveal', store)).toBe(false);
  });

  it('From Selection copies the selection coverage', () => {
    const store = setup();
    const state = store.getState();
    const entry = state.documents[docId(store)]!;
    const alpha = new Uint8Array([0, 64, 128, 255]);
    const selection = { width: W, height: H, alpha, bounds: { x: 0, y: 0, width: W, height: H } };
    store.setState({
      documents: {
        ...state.documents,
        [docId(store)]: { ...entry, doc: { ...entry.doc, selection } },
      },
    });
    expect(addMask('selection', store)).toBe(true);
    expect(maskPixels(store)).toEqual([0, 64, 128, 255]);
  });

  it('disable, invert, delete are each one undoable step', () => {
    const store = setup();
    addMask('hide', store);
    expect(setMaskEnabled(false, undefined, store)).toBe(true);
    expect(layer(store).mask!.enabled).toBe(false);
    undo(store);
    expect(layer(store).mask!.enabled).toBe(true);

    expect(invertMask(store)).toBe(true);
    expect(maskPixels(store)).toEqual([255, 255, 255, 255]);
    undo(store);
    expect(maskPixels(store)).toEqual([0, 0, 0, 0]);

    expect(deleteMask(store)).toBe(true);
    expect(layer(store).mask).toBeNull();
    undo(store);
    expect(maskPixels(store)).toEqual([0, 0, 0, 0]);
  });

  it('Apply multiplies the alpha by the mask and removes the mask; undo restores both', () => {
    const store = setup();
    addMask('reveal', store);
    const maskId = layer(store).mask!.buffer;
    store.setState({
      bufferStore: new Map(store.getState().bufferStore).set(
        maskId,
        new Uint8Array([0, 128, 255, 255]),
      ),
    });
    const before = [...store.getState().bufferStore.get('buf-a')!];
    expect(applyMask(store)).toBe(true);
    expect(layer(store).mask).toBeNull();
    const after = [...store.getState().bufferStore.get('buf-a')!];
    expect(after.slice(0, 4)).toEqual([0, 0, 0, 0]);
    expect(after.slice(4, 8)).toEqual([200, 200, 200, Math.round((200 * 128) / 255)]);
    expect(after.slice(8, 12)).toEqual([200, 200, 200, 200]);
    expect(store.getState().bufferStore.has(maskId)).toBe(false);
    undo(store);
    expect([...store.getState().bufferStore.get('buf-a')!]).toEqual(before);
    expect(maskPixels(store)).toEqual([0, 128, 255, 255]);
  });

  it('bakeMask keeps pixels outside the document', () => {
    const pixels = new Uint8ClampedArray(2 * 1 * 4).fill(100);
    const out = bakeMask(
      pixels,
      { width: 2, height: 1, offsetX: 1, offsetY: 0 },
      new Uint8Array(2),
      2,
      1,
    );
    expect([...out]).toEqual([0, 0, 0, 0, 100, 100, 100, 100]);
  });
});

describe('paint target and mask view', () => {
  it('follows the active layer and resolves the mask buffer for strokes', () => {
    const store = setup();
    addMask('reveal', store);
    expect(resolveTarget(doc(store), 'mask')).toMatchObject({
      bufferId: layer(store).mask!.buffer,
      channels: 1,
      width: W,
      height: H,
    });
    expect(setPaintTarget('layer', store)).toBe(true);
    expect(getPaintTarget(docId(store), doc(store))).toBe('layer');
    expect(setPaintTarget('mask', store)).toBe(true);
    selectLayer('b', store);
    expect(getPaintTarget(docId(store), doc(store))).toBe('layer');
    expect(setPaintTarget('mask', store)).toBe(false); // b has no mask
    selectLayer('a', store);
    expect(getPaintTarget(docId(store), doc(store))).toBe('mask');
  });

  it('mask view toggles without history and ends when the mask goes', () => {
    const store = setup();
    addMask('reveal', store);
    const stack = store.getState().documents[docId(store)]!.history;
    const undoLabel = stack.canUndo;
    expect(toggleMaskView(store)).toBe(true);
    expect(isMaskViewActive(store)).toBe(true);
    expect(maskViewBuffer(store)).toBe(layer(store).mask!.buffer);
    expect(stack.canUndo).toBe(undoLabel);
    deleteMask(store);
    expect(isMaskViewActive(store)).toBe(false);
    expect(maskViewBuffer(store)).toBeNull();
  });
});
