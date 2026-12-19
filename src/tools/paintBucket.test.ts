import { describe, expect, it } from 'vitest';
import { createDocument } from '../core/document/ops';
import type { Document, PixelLayer } from '../core/document/types';
import { fillBlockReference } from '../core/fill/fillReference';
import { floodFill } from '../core/selection/floodFill';
import { selectionFromAlpha } from '../core/selection/selection';
import { fillRegion, multiplyCoverage } from '../state/actions/fill';
import { historySettled, redo, undo } from '../state/actions/history';
import { setSelection } from '../state/actions/selection';
import { createAppStore, type AppStore } from '../state/store';
import { openLoadedDocument } from '../state/actions/documents';
import { tool } from './paintBucket';
import type { ToolContext, ToolPointer } from './types';

const W = 6;
const H = 4;
const RED = [200, 30, 20, 255];
const BLUE = [20, 40, 210, 255];

function layer(locked = false): PixelLayer {
  return {
    id: 'a',
    kind: 'pixel',
    name: 'a',
    visible: true,
    locked,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: 'buf-a',
    width: W,
    height: H,
    offsetX: 0,
    offsetY: 0,
  };
}

/** Left half red, right half blue. */
function setup(locked = false): AppStore {
  const store = createAppStore({ storage: null });
  const doc: Document = {
    ...createDocument({ name: 'T', width: W, height: H }),
    layers: [layer(locked)],
    activeLayerId: 'a',
    selectedLayerIds: ['a'],
  };
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) pixels.set(p % W < W / 2 ? RED : BLUE, p * 4);
  openLoadedDocument(
    { doc, buffers: new Map([['buf-a', pixels]]), name: 'T', filePath: 'C:/t.pvs' },
    store,
  );
  return store;
}

const pixelsOf = (store: AppStore) => [...store.getState().bufferStore.get('buf-a')!];

function activeDoc(store: AppStore): Document {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!.doc;
}

function context(store: AppStore, options: Record<string, string | number | boolean> = {}) {
  const defaults = Object.fromEntries(tool.optionsSchema.map((o) => [o.key, o.default]));
  return {
    actions: { store, commit: () => false },
    colors: { fg: '#00ff00', bg: '#ffffff' },
    options: { ...defaults, ...options },
    doc: activeDoc(store),
    renderer: {},
  } as unknown as ToolContext;
}

function pointer(x: number, y: number): ToolPointer {
  return {
    docX: x + 0.5,
    docY: y + 0.5,
    screenX: 0,
    screenY: 0,
    pressure: 1,
    pointerType: 'mouse',
    buttons: 1,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    timeStamp: 0,
    pointerId: 1,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  await historySettled();
}

describe('paint bucket', () => {
  it('multiplies coverage', () => {
    expect([...multiplyCoverage(Uint8Array.of(255, 128, 0), Uint8Array.of(255, 255, 9))]).toEqual([
      255, 128, 0,
    ]);
  });

  it('fills the flood-fill region with the foreground colour as one undoable step', async () => {
    const store = setup();
    const before = pixelsOf(store);
    tool.onPointerDown!(pointer(0, 0), context(store, { antiAlias: false }));
    await settle();
    const after = pixelsOf(store);
    for (let p = 0; p < W * H; p++) {
      const expected = p % W < W / 2 ? [0, 255, 0, 255] : BLUE;
      expect(after.slice(p * 4, p * 4 + 4)).toEqual(expected);
    }
    expect(store.getState().documents[store.getState().activeDocumentId!]!.history.undoLabel).toBe(
      'Paint Bucket',
    );
    undo(store);
    await settle();
    expect(pixelsOf(store)).toEqual(before);
    redo(store);
    await settle();
    expect(pixelsOf(store)).toEqual(after);
  });

  it('matches the CPU reference with anti-aliased coverage and clips to the selection', async () => {
    const store = setup();
    const before = Uint8ClampedArray.from(pixelsOf(store));
    const mask = floodFill(before, W, H, 0, 0, { tolerance: 32, antiAlias: true });
    const sel = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) sel[p] = Math.floor(p / W) < 2 ? 255 : 0;
    setSelection(selectionFromAlpha(W, H, sel), 'Rectangular Marquee', store);
    const fill = {
      color: [0, 255, 0] as [number, number, number],
      opacity: 0.5,
      blendMode: 'normal' as const,
    };
    expect(await fillRegion('Paint Bucket', mask, fill, store, null)).toBe(true);
    await historySettled();
    const expected = fillBlockReference(
      { pixels: before, width: W, height: H, channels: 4 },
      multiplyCoverage(mask, sel),
      fill,
    );
    expect(pixelsOf(store)).toEqual([...expected]);
    // Rows outside the selection are unchanged.
    expect(pixelsOf(store).slice(2 * W * 4)).toEqual([...before.slice(2 * W * 4)]);
  });

  it('does nothing outside the document or on a locked layer', async () => {
    const store = setup();
    const before = pixelsOf(store);
    tool.onPointerDown!(pointer(-1, 0), context(store));
    tool.onPointerDown!(pointer(0, H), context(store));
    await settle();
    expect(pixelsOf(store)).toEqual(before);

    const locked = setup(true);
    const lockedBefore = pixelsOf(locked);
    tool.onPointerDown!(pointer(0, 0), context(locked));
    await settle();
    expect(pixelsOf(locked)).toEqual(lockedBefore);
    expect(
      locked.getState().documents[locked.getState().activeDocumentId!]!.history.undoLabel,
    ).toBeNull();
  });
});
