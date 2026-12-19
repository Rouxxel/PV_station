import { describe, expect, it } from 'vitest';
import { compositeDocument } from '../../core/compositing/reference';
import type { Document, Layer, PixelLayer } from '../../core/document/types';
import {
  adjustmentLayer,
  documentOf,
  groupLayer,
  maskValues,
  pixelLayer,
  rgbaPixels,
  type Rgba8,
} from '../../test/fixtures/compositing/builders';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { redo, undo } from './history';
import {
  flattenBlocker,
  flattenImage,
  mergeDown,
  mergeDownBlocker,
  mergeVisible,
  mergeVisibleBlocker,
  type MergeNotice,
} from './layerMerge';
import { subscribeLayerNotices } from './layers';

const W = 2;
const H = 2;

function layer(id: string, overrides: Partial<Omit<PixelLayer, 'kind' | 'id'>> = {}): PixelLayer {
  return pixelLayer(id, { width: W, height: H, buffer: `buf-${id}`, ...overrides });
}

const PIXELS: Record<string, readonly Rgba8[]> = {
  base: [
    [200, 100, 50, 255],
    [10, 20, 30, 255],
    [255, 255, 255, 255],
    [0, 128, 255, 255],
  ],
  mult: [
    [128, 128, 128, 255],
    [255, 0, 0, 200],
    [0, 0, 0, 0],
    [60, 200, 90, 128],
  ],
  mid: [
    [0, 255, 0, 255],
    [0, 0, 255, 100],
    [255, 0, 255, 40],
    [9, 9, 9, 255],
  ],
  hidden: [
    [1, 2, 3, 255],
    [4, 5, 6, 255],
    [7, 8, 9, 255],
    [10, 11, 12, 255],
  ],
  top: [
    [255, 255, 0, 128],
    [0, 0, 0, 0],
    [30, 60, 90, 255],
    [0, 0, 0, 0],
  ],
};

/** Bottom -> top: base, mult (Multiply, 80 %, masked), mid (60 %), hidden, top. */
function fixtureLayers(): Layer[] {
  return [
    layer('base'),
    layer('mult', {
      blendMode: 'multiply',
      opacity: 0.8,
      mask: { buffer: 'mask-mult', enabled: true },
    }),
    layer('mid', { opacity: 0.6 }),
    layer('hidden', { visible: false }),
    layer('top'),
  ];
}

function setup(layers: Layer[] = fixtureLayers(), active = 'mult'): AppStore {
  const store = createAppStore({ storage: null });
  const doc: Document = {
    ...documentOf(W, H, layers),
    activeLayerId: active,
    selectedLayerIds: [active],
  };
  const buffers = new Map<string, Uint8ClampedArray | Uint8Array>(
    Object.entries(PIXELS).map(([id, pixels]) => [`buf-${id}`, rgbaPixels(pixels)]),
  );
  buffers.set('mask-mult', maskValues([255, 128, 0, 64]));
  openLoadedDocument({ doc, buffers, name: 'T', filePath: 'C:/t.pvs' }, store);
  return store;
}

function current(store: AppStore) {
  const state = store.getState();
  return { entry: state.documents[state.activeDocumentId!]!, buffers: state.bufferStore };
}

function compositeOf(store: AppStore): Uint8ClampedArray {
  const { entry, buffers } = current(store);
  return compositeDocument(entry.doc, buffers).toStraightRgba8();
}

function snapshot(store: AppStore) {
  const { entry, buffers } = current(store);
  return {
    layers: structuredClone(entry.doc.layers),
    active: entry.doc.activeLayerId,
    selected: [...entry.doc.selectedLayerIds],
    buffers: new Map([...buffers].map(([id, pixels]) => [id, Array.from(pixels)])),
  };
}

function maxDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

function notices(): { list: MergeNotice[]; stop: () => void } {
  const list: MergeNotice[] = [];
  // Merge refusals share the layer notice channel the Layers panel footer shows.
  const stop = subscribeLayerNotices((notice) => list.push(notice as MergeNotice));
  return { list, stop };
}

describe('mergeDown', () => {
  it('merges the active layer into the one below, keeping the look', () => {
    const store = setup();
    const before = compositeOf(store);
    const original = snapshot(store);
    expect(mergeDown(store)).toBe(true);
    const { entry, buffers } = current(store);
    const ids = entry.doc.layers.map((l) => l.id);
    expect(ids).toEqual(['base', 'mid', 'hidden', 'top']);
    const merged = entry.doc.layers[0] as PixelLayer;
    expect(merged).toMatchObject({
      name: 'base',
      blendMode: 'normal',
      opacity: 1,
      mask: null,
      width: W,
      height: H,
    });
    expect(merged.buffer).not.toBe('buf-base');
    expect(buffers.has('buf-base')).toBe(false);
    expect(buffers.has('buf-mult')).toBe(false);
    expect(buffers.has('mask-mult')).toBe(false);
    expect(entry.doc.activeLayerId).toBe('base');
    expect(entry.doc.selectedLayerIds).toEqual(['base']);
    expect(entry.history.undoLabels().at(-1)).toBe('Merge Down');
    expect(maxDiff(compositeOf(store), before)).toBeLessThanOrEqual(1);

    expect(undo(store)).toBe(true);
    expect(snapshot(store)).toEqual(original);
    expect(redo(store)).toBe(true);
    expect(current(store).entry.doc.layers.map((l) => l.id)).toEqual(ids);
  });

  it('undo puts back the very same buffer arrays', () => {
    const store = setup();
    const arrays = new Map(current(store).buffers);
    mergeDown(store);
    undo(store);
    for (const [id, pixels] of arrays) expect(current(store).buffers.get(id)).toBe(pixels);
  });

  it('is refused for locked, hidden, non-pixel or bottom layers', () => {
    const cases: [Layer[], string, MergeNotice][] = [
      [[layer('base', { locked: true }), layer('mult')], 'mult', 'LAYER LOCKED'],
      [[layer('base'), layer('mult', { locked: true })], 'mult', 'LAYER LOCKED'],
      [[layer('base', { visible: false }), layer('mult')], 'mult', 'LAYER HIDDEN'],
      [[adjustmentLayer('adj'), layer('mult')], 'mult', 'NOT A PIXEL LAYER'],
      [[groupLayer('g', [layer('base')]), layer('mult')], 'mult', 'NOT A PIXEL LAYER'],
      [[layer('base'), layer('mult')], 'base', 'NO LAYER BELOW'],
      [
        [layer('base'), layer('mult', { clipped: true })],
        'mult',
        'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET',
      ],
    ];
    for (const [layers, active, expected] of cases) {
      const store = setup(layers, active);
      const { list, stop } = notices();
      expect(mergeDownBlocker(current(store).entry.doc)).toBe(expected);
      expect(mergeDown(store)).toBe(false);
      stop();
      expect(list).toEqual([expected]);
      expect(current(store).entry.history.undoLabels()).toEqual([]);
    }
  });

  it('merges siblings inside a group', () => {
    const store = setup([groupLayer('g', [layer('base'), layer('mult')])], 'mult');
    expect(mergeDown(store)).toBe(true);
    const group = current(store).entry.doc.layers[0]!;
    expect(group.kind === 'group' && group.children.map((l) => l.id)).toEqual(['base']);
  });
});

describe('mergeVisible', () => {
  it('merges the visible layers into the active one and keeps hidden layers', () => {
    const store = setup();
    const before = compositeOf(store);
    const original = snapshot(store);
    expect(mergeVisible(store)).toBe(true);
    const { entry } = current(store);
    expect(entry.doc.layers.map((l) => l.id)).toEqual(['mult', 'hidden']);
    expect(entry.doc.layers[0]).toMatchObject({ name: 'mult', blendMode: 'normal', mask: null });
    expect(entry.history.undoLabels().at(-1)).toBe('Merge Visible');
    expect(maxDiff(compositeOf(store), before)).toBeLessThanOrEqual(1);
    undo(store);
    expect(snapshot(store)).toEqual(original);
  });

  it('uses the topmost visible layer when the active one is hidden', () => {
    const store = setup(fixtureLayers(), 'hidden');
    expect(mergeVisible(store)).toBe(true);
    expect(current(store).entry.doc.layers.map((l) => l.id)).toEqual(['hidden', 'top']);
  });

  it('is refused with fewer than two visible layers, locked or unsupported layers', () => {
    const cases: [Layer[], MergeNotice][] = [
      [[layer('base'), layer('mult', { visible: false })], 'NOTHING TO MERGE'],
      [[layer('base', { locked: true }), layer('mult')], 'LAYER LOCKED'],
      [
        [layer('base'), groupLayer('g', [layer('mult')])],
        'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET',
      ],
    ];
    for (const [layers, expected] of cases) {
      const store = setup(layers, 'base');
      expect(mergeVisibleBlocker(current(store).entry.doc)).toBe(expected);
      expect(mergeVisible(store)).toBe(false);
    }
  });
});

describe('flattenImage', () => {
  it('flattens onto white into one opaque Background layer', () => {
    const store = setup([layer('mid'), layer('hidden', { visible: false }), layer('top')], 'top');
    const { entry, buffers } = current(store);
    const before = compositeDocument(entry.doc, buffers).premultiplied;
    const original = snapshot(store);
    expect(flattenImage(store)).toBe(true);
    const after = current(store);
    expect(after.entry.doc.layers).toHaveLength(1);
    const flat = after.entry.doc.layers[0] as PixelLayer;
    expect(flat).toMatchObject({ name: 'Background', opacity: 1, blendMode: 'normal' });
    expect(after.entry.doc.activeLayerId).toBe(flat.id);
    for (const id of ['buf-mid', 'buf-hidden', 'buf-top'])
      expect(after.buffers.has(id)).toBe(false);
    expect(after.buffers.has(flat.buffer)).toBe(true);
    const pixels = after.buffers.get(flat.buffer)!;
    for (let i = 0; i < pixels.length; i += 4) {
      expect(pixels[i + 3]).toBe(255);
      for (let c = 0; c < 3; c++) {
        const expected = (before[i + c]! + 1 - before[i + 3]!) * 255;
        expect(Math.abs(pixels[i + c]! - expected)).toBeLessThanOrEqual(0.5);
      }
    }
    expect(after.entry.history.undoLabels().at(-1)).toBe('Flatten Image');
    undo(store);
    expect(snapshot(store)).toEqual(original);
  });

  it('flattens locked layers but refuses visible groups', () => {
    const locked = setup([layer('base', { locked: true })], 'base');
    expect(flattenImage(locked)).toBe(true);
    const grouped = setup([groupLayer('g', [layer('base')])], 'g');
    expect(flattenBlocker(current(grouped).entry.doc)).toBe(
      'GROUPS, CLIPPING AND ADJUSTMENTS CANNOT BE MERGED YET',
    );
    expect(flattenImage(grouped)).toBe(false);
    const hiddenGroup = setup(
      [layer('base'), { ...groupLayer('g', [layer('mult')]), visible: false }],
      'base',
    );
    expect(flattenImage(hiddenGroup)).toBe(true);
    expect(current(hiddenGroup).buffers.has('buf-base')).toBe(false);
    expect(current(hiddenGroup).buffers.has('buf-mult')).toBe(false);
  });
});
