import { describe, expect, it } from 'vitest';
import type { Document } from '../document/types';
import { selectionFromAlpha } from '../selection/selection';
import { createAppStore, type AppStore } from '../../state/store';
import { openLoadedDocument } from '../../state/actions/documents';
import { applyGradient, type GradientOptions } from '../../state/actions/fill';
import { historySettled, redo, undo } from '../../state/actions/history';
import { setPaintTarget } from '../../state/actions/masks';
import { enterQuickMask, quickMaskAlpha, setSelection } from '../../state/actions/selection';
import type { FillBlock } from './fillReference';
import {
  constrainGradientEnd,
  gradientBlockReference,
  gradientColorAt,
  gradientStops,
  gradientT,
  isGradientFill,
  type GradientFill,
  type GradientSpec,
} from './gradient';

const BLACK = [0, 0, 0, 255] as const;
const WHITE = [255, 255, 255, 255] as const;

function spec(shape: GradientSpec['shape'], x0: number, y0: number, x1: number, y1: number) {
  return { shape, start: { x: x0, y: y0 }, end: { x: x1, y: y1 }, from: BLACK, to: WHITE };
}

function rgbaBlock(width: number, height: number, pixel: readonly number[]): FillBlock {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set(pixel, i * 4);
  return { pixels, width, height, channels: 4 };
}

describe('gradientT', () => {
  it('projects onto start→end for linear gradients, clamped to 0..1', () => {
    const s = spec('linear', 0, 0, 10, 0);
    expect(gradientT(s, 0, 5)).toBe(0);
    expect(gradientT(s, 5, -3)).toBe(0.5);
    expect(gradientT(s, 10, 9)).toBe(1);
    expect(gradientT(s, -4, 0)).toBe(0);
    expect(gradientT(s, 14, 0)).toBe(1);
    const diagonal = spec('linear', 0, 0, 4, 4);
    expect(gradientT(diagonal, 4, 0)).toBe(0.5);
  });

  it('uses the distance from start over |end − start| for radial gradients', () => {
    const s = spec('radial', 5, 5, 5, 15);
    expect(gradientT(s, 5, 5)).toBe(0);
    expect(gradientT(s, 10, 5)).toBe(0.5);
    expect(gradientT(s, 8, 9)).toBe(0.5);
    expect(gradientT(s, 5, 30)).toBe(1);
  });

  it('gives t = 1 for a zero-length gradient', () => {
    expect(gradientT(spec('linear', 3, 3, 3, 3), 0, 0)).toBe(1);
    expect(gradientT(spec('radial', 3, 3, 3, 3), 3, 3)).toBe(1);
  });
});

describe('gradientColorAt and gradientStops', () => {
  it('interpolates opaque stops straight', () => {
    const c = gradientColorAt([0, 100, 200, 255], [255, 0, 100, 255], 0.5);
    expect([...c.subarray(0, 4)].map((v) => v * 255)).toEqual([127.5, 50, 150, 255]);
    expect(c[4]).toBeCloseTo(0.299 * 0.5 + (0.587 * 50) / 255 + (0.114 * 150) / 255, 12);
  });

  it('keeps the opaque stop colour towards a transparent stop (premultiplied, no dark fringe)', () => {
    // A transparent black stop must not darken the ramp: colour stays red, alpha falls.
    const c = gradientColorAt([255, 0, 0, 255], [0, 0, 0, 0], 0.75);
    expect(c[0]).toBeCloseTo(1, 12);
    expect(c[1]).toBe(0);
    expect(c[3]).toBeCloseTo(0.25, 12);
  });

  it('builds FG→BG and FG→Transparent stops and swaps them on reverse', () => {
    expect(gradientStops([1, 2, 3], [4, 5, 6], 'fg-bg', false)).toEqual([
      [1, 2, 3, 255],
      [4, 5, 6, 255],
    ]);
    expect(gradientStops([1, 2, 3], [4, 5, 6], 'fg-transparent', false)).toEqual([
      [1, 2, 3, 255],
      [1, 2, 3, 0],
    ]);
    expect(gradientStops([1, 2, 3], [4, 5, 6], 'fg-bg', true)).toEqual([
      [4, 5, 6, 255],
      [1, 2, 3, 255],
    ]);
  });

  it('tells gradient fills from solid fills', () => {
    const fill: GradientFill = {
      gradient: spec('linear', 0, 0, 1, 0),
      opacity: 1,
      blendMode: 'normal',
    };
    expect(isGradientFill(fill)).toBe(true);
    expect(isGradientFill({ color: [0, 0, 0], opacity: 1, blendMode: 'normal' })).toBe(false);
  });
});

describe('gradientBlockReference', () => {
  it('samples pixel centres: a 0→10 black→white ramp over 10 px', () => {
    const out = gradientBlockReference(rgbaBlock(10, 1, [0, 0, 0, 0]), null, {
      gradient: spec('linear', 0, 0, 10, 0),
      opacity: 1,
      blendMode: 'normal',
    });
    const reds = Array.from({ length: 10 }, (_, x) => out[x * 4]);
    expect(reds).toEqual(Array.from({ length: 10 }, (_, x) => Math.round(255 * ((x + 0.5) / 10))));
    expect(Array.from({ length: 10 }, (_, x) => out[x * 4 + 3])).toEqual(new Array(10).fill(255));
  });

  it('places the block with its origin in the target', () => {
    const full = gradientBlockReference(rgbaBlock(10, 1, [0, 0, 0, 0]), null, {
      gradient: spec('linear', 0, 0, 10, 0),
      opacity: 1,
      blendMode: 'normal',
    });
    const part = gradientBlockReference(rgbaBlock(4, 1, [0, 0, 0, 0]), null, {
      gradient: spec('linear', 0, 0, 10, 0),
      opacity: 1,
      blendMode: 'normal',
      origin: { x: 3, y: 0 },
    });
    expect([...part]).toEqual([...full.subarray(12, 28)]);
  });

  it('fades FG→Transparent alpha and scales by opacity and coverage, keeping uncovered bytes', () => {
    const block = rgbaBlock(4, 1, [9, 8, 7, 0]);
    const out = gradientBlockReference(block, new Uint8Array([255, 255, 0, 128]), {
      gradient: { ...spec('linear', 0, 0, 4, 0), from: [200, 50, 10, 255], to: [200, 50, 10, 0] },
      opacity: 0.5,
      blendMode: 'normal',
    });
    // t = 0.125: a = 0.875 · 0.5; t = 0.375: 0.625 · 0.5; t = 0.875: 0.125 · 0.5 · 128/255.
    expect([...out.subarray(0, 4)]).toEqual([200, 50, 10, Math.round(255 * 0.4375)]);
    expect([...out.subarray(4, 8)]).toEqual([200, 50, 10, Math.round(255 * 0.3125)]);
    expect([...out.subarray(8, 12)]).toEqual([9, 8, 7, 0]);
    expect(out[15]).toBe(Math.round(255 * ((0.0625 * 128) / 255)));
  });

  it('paints the luminance of the gradient colour on masks', () => {
    const block: FillBlock = { pixels: new Uint8Array(2), width: 2, height: 1, channels: 1 };
    const out = gradientBlockReference(block, null, {
      gradient: { ...spec('linear', 0, 0, 2, 0), from: [255, 0, 0, 255], to: [0, 0, 255, 255] },
      opacity: 1,
      blendMode: 'normal',
    });
    const grey = (t: number) => Math.round(255 * (0.299 * (1 - t) + 0.114 * t));
    expect([...out]).toEqual([grey(0.25), grey(0.75)]);
  });
});

describe('constrainGradientEnd', () => {
  const o = { x: 10, y: 10 };
  it('snaps to horizontal, vertical and diagonal directions', () => {
    expect(constrainGradientEnd(o, { x: 30, y: 13 })).toEqual({ x: 30, y: 10 });
    expect(constrainGradientEnd(o, { x: 8, y: -20 })).toEqual({ x: 10, y: -20 });
    expect(constrainGradientEnd(o, { x: 20, y: 22 })).toEqual({ x: 21, y: 21 });
    expect(constrainGradientEnd(o, { x: 0, y: 21 })).toEqual({ x: -0.5, y: 20.5 });
    expect(constrainGradientEnd(o, { x: -10, y: 12 })).toEqual({ x: -10, y: 10 });
  });
  it('keeps a zero-length drag', () => {
    expect(constrainGradientEnd(o, o)).toEqual(o);
  });
});

describe('applyGradient', () => {
  const W = 8;
  const H = 4;

  function setup(): AppStore {
    const store = createAppStore({ storage: null });
    const doc: Document = {
      id: 'g',
      name: 'G',
      width: W,
      height: H,
      ppi: 72,
      layers: [
        {
          id: 'l',
          kind: 'pixel',
          name: 'L',
          visible: true,
          locked: false,
          opacity: 1,
          mask: { buffer: 'mask-l', enabled: true },
          clipped: false,
          blendMode: 'normal',
          buffer: 'buf-l',
          width: W,
          height: H,
          offsetX: 2,
          offsetY: 0,
        },
      ],
      activeLayerId: 'l',
      selectedLayerIds: ['l'],
      selection: null,
      guides: [],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    };
    openLoadedDocument(
      {
        doc,
        name: 'G',
        filePath: 'C:/g.pvs',
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          ['buf-l', new Uint8ClampedArray(W * H * 4)],
          ['mask-l', new Uint8Array(W * H).fill(255)],
        ]),
      },
      store,
    );
    store.setState({ colors: { fg: '#000000', bg: '#ffffff' } });
    return store;
  }

  const options: GradientOptions = {
    shape: 'linear',
    colors: 'fg-bg',
    reverse: false,
    start: { x: 2, y: 0 },
    end: { x: 10, y: 0 },
    opacity: 1,
    blendMode: 'normal',
  };

  const buffer = (store: AppStore, id: string) => [...store.getState().bufferStore.get(id)!];
  const labels = (store: AppStore) => {
    const state = store.getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabels();
  };

  it('applies in the layer’s own pixels (offset) as one undoable Gradient step', async () => {
    const store = setup();
    const before = buffer(store, 'buf-l');
    expect(await applyGradient(options, store, null)).toBe(true);
    await historySettled();
    const after = buffer(store, 'buf-l');
    // Layer x = doc x − 2: the ramp starts at layer pixel 0.
    const row = Array.from({ length: W }, (_, x) => after[x * 4]);
    expect(row).toEqual(Array.from({ length: W }, (_, x) => Math.round((255 * (x + 0.5)) / 8)));
    expect(labels(store)).toEqual(['Gradient']);
    undo(store);
    await historySettled();
    expect(buffer(store, 'buf-l')).toEqual(before);
    redo(store);
    await historySettled();
    expect(buffer(store, 'buf-l')).toEqual(after);
  });

  it('is limited to the selection and writes grey on mask targets', async () => {
    const store = setup();
    const alpha = new Uint8Array(W * H);
    alpha.fill(255, 0, 4);
    setSelection(selectionFromAlpha(W, H, alpha), 'Set Selection', store);
    setPaintTarget('mask', store);
    expect(
      await applyGradient({ ...options, start: { x: 0, y: 0 }, end: { x: 4, y: 0 } }, store, null),
    ).toBe(true);
    const mask = buffer(store, 'mask-l');
    expect(mask.slice(0, 4)).toEqual([32, 96, 159, 223]);
    expect(mask.slice(4)).toEqual(new Array(W * H - 4).fill(255));
  });

  it('paints the Quick Mask buffer, not the layer, in Quick Mask', async () => {
    const store = setup();
    enterQuickMask(store);
    const before = store.getState().bufferStore.get('buf-l');
    const mask = quickMaskAlpha(store);
    expect(await applyGradient(options, store, null)).toBe(true);
    expect(store.getState().bufferStore.get('buf-l')).toBe(before);
    expect(quickMaskAlpha(store)).not.toBe(mask);
  });
});
