import { describe, expect, it } from 'vitest';
import {
  anchorOffset,
  backgroundLayer,
  CANVAS_ANCHORS,
  canvasSize,
  clipToCanvas,
  crop,
  extractRegion,
  flipCanvas,
  imageSize,
  resolveCanvasSize,
  revealAll,
  rotateCanvas,
  trim,
  type Pixels,
} from './imageOps';
import { createDocument } from './ops';
import type { AdjustmentLayer, BufferId, Document, GroupLayer, Layer, PixelLayer } from './types';
import { defaultExposureParams } from '../adjustments/types';
import { invertMat3, resample, scaleMap } from '../geometry/resample';
import { selectionFromAlpha } from '../selection/selection';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function pixel(id: string, overrides: Partial<PixelLayer> = {}): PixelLayer {
  return {
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    kind: 'pixel',
    blendMode: 'normal',
    buffer: `${id}-buf`,
    width: 10,
    height: 8,
    offsetX: 0,
    offsetY: 0,
    ...overrides,
  };
}

/** RGBA buffer whose pixel (x, y) holds [x, y, id, 255]. */
function rgba(width: number, height: number, id = 1): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) out.set([x, y, id, 255], (y * width + x) * 4);
  }
  return out;
}

/** Mask whose value at (x, y) is y * width + x (mod 256). */
function ramp(width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) out[i] = i % 256;
  return out;
}

function pixelAt(pixels: Pixels, width: number, x: number, y: number): number[] {
  return [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
}

interface Fixture {
  doc: Document;
  buffers: Map<BufferId, Pixels>;
}

/**
 * 10×8 document: `base` covering the canvas with a mask, `big` hanging 5 px outside on the left,
 * `far` fully right of the canvas, a group with a mask holding `inner`, an adjustment layer,
 * four guides and a selection.
 */
function fixture(): Fixture {
  const doc0 = createDocument({ name: 'Doc', width: 10, height: 8, id: 'doc' });
  const base = pixel('base', { mask: { buffer: 'base-mask', enabled: true } });
  const big = pixel('big', { width: 12, height: 8, offsetX: -5, offsetY: 0 });
  const far = pixel('far', { width: 3, height: 3, offsetX: 20, offsetY: 2 });
  const inner = pixel('inner', { width: 4, height: 4, offsetX: 3, offsetY: 2 });
  const adjustment: AdjustmentLayer = {
    id: 'adj',
    name: 'adj',
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    kind: 'adjustment',
    blendMode: 'normal',
    adjustment: { type: 'exposure', params: defaultExposureParams() },
  };
  const group: GroupLayer = {
    id: 'group',
    name: 'group',
    visible: true,
    locked: false,
    opacity: 1,
    mask: { buffer: 'group-mask', enabled: true },
    clipped: false,
    kind: 'group',
    blendMode: 'pass-through',
    children: [inner],
    collapsed: false,
  };
  const selAlpha = new Uint8Array(80);
  // Select the 2×2 block at (1, 1) and the pixel (8, 6).
  for (const [x, y] of [
    [1, 1],
    [2, 1],
    [1, 2],
    [2, 2],
    [8, 6],
  ] as const) {
    selAlpha[y * 10 + x] = 255;
  }
  const layers: Layer[] = [base, big, far, group, adjustment];
  const doc: Document = {
    ...doc0,
    layers,
    activeLayerId: 'base',
    selectedLayerIds: ['base'],
    selection: selectionFromAlpha(10, 8, selAlpha),
    guides: [
      { id: 'g1', axis: 'x', position: 4.5 },
      { id: 'g2', axis: 'x', position: 1 },
      { id: 'g3', axis: 'y', position: 7 },
      { id: 'g4', axis: 'y', position: 2 },
    ],
  };
  const buffers = new Map<BufferId, Pixels>([
    ['base-buf', rgba(10, 8, 1)],
    ['base-mask', ramp(10, 8)],
    ['big-buf', rgba(12, 8, 2)],
    ['far-buf', rgba(3, 3, 3)],
    ['inner-buf', rgba(4, 4, 4)],
    ['group-mask', ramp(10, 8)],
  ]);
  return { doc: deepFreeze(doc), buffers };
}

function snapshot(buffers: Map<BufferId, Pixels>): Map<BufferId, number[]> {
  return new Map([...buffers].map(([id, pixels]) => [id, [...pixels]]));
}

/** Applies an operation's replacement buffers to a store copy (the store action does the same). */
function mergeBuffers(
  buffers: Map<BufferId, Pixels>,
  changed: Map<BufferId, Pixels>,
): Map<BufferId, Pixels> {
  const out = new Map(buffers);
  for (const [id, pixels] of changed) out.set(id, pixels);
  return out;
}

function findPixel(doc: Document, id: string): PixelLayer {
  const visit = (layers: readonly Layer[]): PixelLayer | undefined => {
    for (const layer of layers) {
      if (layer.id === id && layer.kind === 'pixel') return layer;
      if (layer.kind === 'group') {
        const found = visit(layer.children);
        if (found) return found;
      }
    }
    return undefined;
  };
  const layer = visit(doc.layers);
  if (!layer) throw new Error(id);
  return layer;
}

// Crop to x 2..8, y 1..6 (6×5).
const RECT = { x: 2, y: 1, width: 6, height: 5 };

describe('clipToCanvas', () => {
  it('rounds the edges and clips to the canvas', () => {
    expect(clipToCanvas({ x: 1.4, y: -3, width: 4.4, height: 50 }, 10, 8)).toEqual({
      x: 1,
      y: 0,
      width: 5,
      height: 8,
    });
    expect(clipToCanvas({ x: 12, y: 0, width: 4, height: 4 }, 10, 8).width).toBe(0);
  });
});

describe('extractRegion', () => {
  it('copies a region into a new array of the same type', () => {
    const src = rgba(4, 3);
    const out = extractRegion(src, 4, 4, { x: 1, y: 1, width: 2, height: 2 });
    expect(out).toBeInstanceOf(Uint8ClampedArray);
    expect(pixelAt(out, 2, 0, 0)).toEqual([1, 1, 1, 255]);
    expect(pixelAt(out, 2, 1, 1)).toEqual([2, 2, 1, 255]);
  });
});

describe('crop', () => {
  for (const deleteCropped of [true, false]) {
    describe(deleteCropped ? 'delete cropped pixels' : 'keep cropped pixels', () => {
      it('sets the size, shifts layers, cuts masks, guides and the selection', () => {
        const { doc, buffers } = fixture();
        const before = snapshot(buffers);
        const { doc: out, buffers: changed } = crop(doc, buffers, RECT, { deleteCropped });

        expect(out.width).toBe(6);
        expect(out.height).toBe(5);
        expect(out.id).toBe(doc.id);
        // Masks are document-sized and cut in both modes.
        for (const id of ['base-mask', 'group-mask']) {
          const mask = changed.get(id)!;
          expect(mask).toBeInstanceOf(Uint8Array);
          expect(mask.length).toBe(30);
          expect(mask[0]).toBe(1 * 10 + 2);
          expect(mask[29]).toBe(5 * 10 + 7);
        }
        // Guides: shifted, the one left of the canvas (x 1 → −1) is gone; y 7 → 6 > 5 is gone.
        expect(out.guides).toEqual([
          { id: 'g1', axis: 'x', position: 2.5 },
          { id: 'g4', axis: 'y', position: 1 },
        ]);
        // Selection: the 2×2 block lands at (−1..0, 0..1) → only column 0 survives.
        expect(out.selection).not.toBeNull();
        const selection = out.selection!;
        expect(selection.width).toBe(6);
        expect(selection.height).toBe(5);
        expect(selection.bounds).toEqual({ x: 0, y: 0, width: 1, height: 2 });
        // Inputs untouched.
        expect(snapshot(buffers)).toEqual(before);
        expect(doc.width).toBe(10);
        expect(findPixel(doc, 'big').offsetX).toBe(-5);
      });
    });
  }

  it('with delete, cuts pixel layers to the canvas', () => {
    const { doc, buffers } = fixture();
    const { doc: out, buffers: changed } = crop(doc, buffers, RECT, { deleteCropped: true });

    const base = findPixel(out, 'base');
    expect(base).toMatchObject({ width: 6, height: 5, offsetX: 0, offsetY: 0 });
    expect(pixelAt(changed.get('base-buf')!, 6, 0, 0)).toEqual([2, 1, 1, 255]);
    expect(pixelAt(changed.get('base-buf')!, 6, 5, 4)).toEqual([7, 5, 1, 255]);

    // big covers doc x −5..7 → kept doc x 2..7 (5 px), buffer x 7..12.
    const big = findPixel(out, 'big');
    expect(big).toMatchObject({ width: 5, height: 5, offsetX: 0, offsetY: 0 });
    expect(pixelAt(changed.get('big-buf')!, 5, 0, 0)).toEqual([7, 1, 2, 255]);

    // far is entirely outside → 1×1 transparent at 0,0.
    const far = findPixel(out, 'far');
    expect(far).toMatchObject({ width: 1, height: 1, offsetX: 0, offsetY: 0 });
    expect([...changed.get('far-buf')!]).toEqual([0, 0, 0, 0]);

    // inner lies fully inside: buffer unchanged, offset shifted.
    const inner = findPixel(out, 'inner');
    expect(inner).toMatchObject({ width: 4, height: 4, offsetX: 1, offsetY: 1 });
    expect(changed.has('inner-buf')).toBe(false);
  });

  it('with keep, leaves pixel buffers alone and only shifts offsets', () => {
    const { doc, buffers } = fixture();
    const { doc: out, buffers: changed } = crop(doc, buffers, RECT, { deleteCropped: false });
    expect([...changed.keys()].sort()).toEqual(['base-mask', 'group-mask']);
    expect(findPixel(out, 'base')).toMatchObject({
      width: 10,
      height: 8,
      offsetX: -2,
      offsetY: -1,
    });
    expect(findPixel(out, 'big')).toMatchObject({ width: 12, offsetX: -7, offsetY: -1 });
    expect(findPixel(out, 'far')).toMatchObject({ width: 3, offsetX: 18, offsetY: 1 });
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: 1, offsetY: 1 });
  });

  it('clears the selection when nothing selected is left', () => {
    const { doc, buffers } = fixture();
    const { doc: out } = crop(
      doc,
      buffers,
      { x: 4, y: 3, width: 2, height: 2 },
      {
        deleteCropped: true,
      },
    );
    expect(out.selection).toBeNull();
  });

  it('snaps a fractional rectangle and clips it to the canvas', () => {
    const { doc, buffers } = fixture();
    const { doc: out } = crop(
      doc,
      buffers,
      { x: -3, y: 0.6, width: 5.2, height: 100 },
      {
        deleteCropped: false,
      },
    );
    expect(out.width).toBe(2);
    expect(out.height).toBe(7);
    expect(findPixel(out, 'base')).toMatchObject({ offsetX: 0, offsetY: -1 });
  });

  it('throws on a rectangle that misses the canvas', () => {
    const { doc, buffers } = fixture();
    expect(() =>
      crop(doc, buffers, { x: 11, y: 0, width: 3, height: 3 }, { deleteCropped: true }),
    ).toThrow(RangeError);
  });

  it('keeps every buffer for a full-canvas crop in keep mode', () => {
    const { doc, buffers } = fixture();
    const { doc: out, buffers: changed } = crop(
      doc,
      buffers,
      { x: 0, y: 0, width: 10, height: 8 },
      {
        deleteCropped: false,
      },
    );
    expect(changed.size).toBe(0);
    expect(out.layers).toEqual(doc.layers);
    expect(out.selection).toBe(doc.selection);
  });
});

describe('anchorOffset', () => {
  // Rows top → bottom, columns left → right.
  const GROW = [
    [0, 0],
    [2, 0],
    [5, 0],
    [0, 2],
    [2, 2],
    [5, 2],
    [0, 5],
    [2, 5],
    [5, 5],
  ];
  const SHRINK = [
    [0, 0],
    [-3, 0],
    [-5, 0],
    [0, -3],
    [-3, -3],
    [-5, -3],
    [0, -5],
    [-3, -5],
    [-5, -5],
  ];
  it('places the old canvas at each of the 9 anchors when growing', () => {
    expect(CANVAS_ANCHORS.map((a) => Object.values(anchorOffset(a, 10, 8, 15, 13)))).toEqual(GROW);
  });
  it('places the old canvas at each of the 9 anchors when shrinking (floored)', () => {
    expect(CANVAS_ANCHORS.map((a) => Object.values(anchorOffset(a, 10, 8, 5, 3)))).toEqual(SHRINK);
  });
  it('handles one axis growing while the other shrinks', () => {
    expect(anchorOffset('bottom-right', 10, 8, 14, 6)).toEqual({ x: 4, y: -2 });
    expect(anchorOffset('center', 10, 8, 13, 5)).toEqual({ x: 1, y: -2 });
  });
});

describe('resolveCanvasSize', () => {
  it('uses absolute sizes as typed and adds relative ones', () => {
    const current = { width: 10, height: 8 };
    expect(resolveCanvasSize(current, { width: 20, height: 4, relative: false })).toEqual({
      width: 20,
      height: 4,
    });
    expect(resolveCanvasSize(current, { width: 6, height: -3, relative: true })).toEqual({
      width: 16,
      height: 5,
    });
  });
});

const RED = { r: 255, g: 0, b: 0 };

describe('canvasSize', () => {
  it('grows from the centre: background extended, layers shifted, masks revealed', () => {
    const { doc, buffers } = fixture();
    const before = snapshot(buffers);
    const { doc: out, buffers: changed } = canvasSize(doc, buffers, {
      width: 15,
      height: 13,
      anchor: 'center',
      extension: RED,
    });
    expect([out.width, out.height]).toEqual([15, 13]);
    // The opaque canvas-covering bottom layer is the background: redrawn at the new size.
    expect(findPixel(out, 'base')).toMatchObject({ width: 15, height: 13, offsetX: 0, offsetY: 0 });
    const base = changed.get('base-buf')!;
    expect(base.length).toBe(15 * 13 * 4);
    expect(pixelAt(base, 15, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(base, 15, 14, 12)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(base, 15, 2, 2)).toEqual([0, 0, 1, 255]);
    expect(pixelAt(base, 15, 11, 9)).toEqual([9, 7, 1, 255]);
    expect(pixelAt(base, 15, 12, 10)).toEqual([255, 0, 0, 255]);
    // Other layers keep their buffers and shift by (2, 2).
    for (const id of ['big-buf', 'far-buf', 'inner-buf']) expect(changed.has(id)).toBe(false);
    expect(findPixel(out, 'big')).toMatchObject({ width: 12, offsetX: -3, offsetY: 2 });
    expect(findPixel(out, 'far')).toMatchObject({ offsetX: 22, offsetY: 4 });
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: 5, offsetY: 4 });
    // Masks: reframed, the new area reveals (255).
    for (const id of ['base-mask', 'group-mask']) {
      const mask = changed.get(id)!;
      expect(mask.length).toBe(15 * 13);
      expect(mask[0]).toBe(255);
      expect(mask[2 * 15 + 2]).toBe(0);
      expect(mask[(2 + 7) * 15 + 2 + 9]).toBe((7 * 10 + 9) % 256);
    }
    // Guides and selection shift.
    expect(out.guides.map((g) => g.position)).toEqual([6.5, 3, 9, 4]);
    expect(out.selection!.bounds).toEqual({ x: 3, y: 3, width: 8, height: 6 });
    expect(snapshot(buffers)).toEqual(before);
  });

  it('shrinks from the bottom right: background cut, guides and selection cut', () => {
    const { doc, buffers } = fixture();
    const { doc: out, buffers: changed } = canvasSize(doc, buffers, {
      width: 6,
      height: 5,
      anchor: 'bottom-right',
      extension: RED,
    });
    // Offset (−4, −3).
    expect(findPixel(out, 'base')).toMatchObject({ width: 6, height: 5, offsetX: 0, offsetY: 0 });
    expect(pixelAt(changed.get('base-buf')!, 6, 0, 0)).toEqual([4, 3, 1, 255]);
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: -1, offsetY: -1 });
    expect(changed.get('base-mask')![0]).toBe(3 * 10 + 4);
    // x 4.5 → 0.5, x 1 → −3 (gone), y 7 → 4, y 2 → −1 (gone).
    expect(out.guides).toEqual([
      { id: 'g1', axis: 'x', position: 0.5 },
      { id: 'g3', axis: 'y', position: 4 },
    ]);
    // Only the pixel (8, 6) → (4, 3) stays selected.
    expect(out.selection!.bounds).toEqual({ x: 4, y: 3, width: 1, height: 1 });
  });

  it('leaves the new area transparent without a background or with a transparent extension', () => {
    const { doc, buffers } = fixture();
    const holey = new Map(buffers);
    const base = new Uint8ClampedArray(buffers.get('base-buf')!);
    base[3] = 254;
    holey.set('base-buf', base);
    expect(backgroundLayer(doc, holey)).toBeNull();
    const { doc: out, buffers: changed } = canvasSize(doc, holey, {
      width: 12,
      height: 8,
      anchor: 'left',
      extension: RED,
    });
    expect(changed.has('base-buf')).toBe(false);
    expect(findPixel(out, 'base')).toMatchObject({ width: 10, offsetX: 0 });

    const { buffers: clear } = canvasSize(doc, buffers, {
      width: 12,
      height: 8,
      anchor: 'right',
      extension: 'transparent',
    });
    const pixels = clear.get('base-buf')!;
    expect(pixelAt(pixels, 12, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(pixelAt(pixels, 12, 2, 0)).toEqual([0, 0, 1, 255]);
  });

  it('returns the same document for the same size and rejects sizes out of range', () => {
    const { doc, buffers } = fixture();
    const same = canvasSize(doc, buffers, {
      width: 10,
      height: 8,
      anchor: 'center',
      extension: RED,
    });
    expect(same.doc).toBe(doc);
    expect(same.buffers.size).toBe(0);
    for (const [width, height] of [
      [0, 8],
      [10, 16385],
      [2.5, 8],
    ] as const) {
      expect(() =>
        canvasSize(doc, buffers, { width, height, anchor: 'center', extension: RED }),
      ).toThrow(RangeError);
    }
  });
});

describe('imageSize', () => {
  it('doubles every layer, mask, guide and the selection (nearest = pixel replication)', () => {
    const { doc, buffers } = fixture();
    const before = snapshot(buffers);
    const { doc: out, buffers: changed } = imageSize(doc, buffers, {
      width: 20,
      height: 16,
      ppi: 144,
      resample: true,
      method: 'nearest',
    });
    expect([out.width, out.height, out.ppi]).toEqual([20, 16, 144]);
    expect(findPixel(out, 'base')).toMatchObject({ width: 20, height: 16, offsetX: 0, offsetY: 0 });
    expect(findPixel(out, 'big')).toMatchObject({ width: 24, height: 16, offsetX: -10 });
    expect(findPixel(out, 'far')).toMatchObject({ width: 6, height: 6, offsetX: 40, offsetY: 4 });
    expect(findPixel(out, 'inner')).toMatchObject({ width: 8, height: 8, offsetX: 6, offsetY: 4 });
    const base = changed.get('base-buf')!;
    const bad: string[] = [];
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 20; x++) {
        const got = pixelAt(base, 20, x, y).join();
        const want = [x >> 1, y >> 1, 1, 255].join();
        if (got !== want) bad.push(`${x},${y}: ${got}`);
      }
    }
    expect(bad).toEqual([]);
    const mask = changed.get('base-mask')!;
    expect(mask.length).toBe(20 * 16);
    expect(mask[5 * 20 + 7]).toBe(2 * 10 + 3);
    expect(changed.get('group-mask')!.length).toBe(20 * 16);
    expect(out.guides.map((g) => g.position)).toEqual([9, 2, 14, 4]);
    expect(out.selection!.bounds).toEqual({ x: 2, y: 2, width: 16, height: 12 });
    expect(snapshot(buffers)).toEqual(before);
    expect(doc.width).toBe(10);
  });

  it('rounds layer edges consistently for a non-integer scale', () => {
    const { doc, buffers } = fixture();
    const { doc: out } = imageSize(doc, buffers, {
      width: 15,
      height: 12,
      ppi: 72,
      resample: true,
      method: 'bilinear',
    });
    // inner: x 3..7 → 4.5..10.5 → 5..11 (Math.round), y 2..6 → 3..9.
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: 5, width: 6, offsetY: 3, height: 6 });
    // big: x −5..7 → −7.5..10.5 → −7..11.
    expect(findPixel(out, 'big')).toMatchObject({ offsetX: -7, width: 18 });
    expect(findPixel(out, 'base')).toMatchObject({ width: 15, height: 12 });
  });

  it('matches the reference resampler under the exact document scale', () => {
    const { doc, buffers } = fixture();
    const width = 17;
    const height = 13;
    const { buffers: changed } = imageSize(doc, buffers, {
      width,
      height,
      ppi: 72,
      resample: true,
      method: 'bicubic',
    });
    const inverse = invertMat3(scaleMap(width / doc.width, height / doc.height));
    const expected = resample(
      buffers.get('base-buf')!,
      doc.width,
      doc.height,
      width,
      height,
      inverse,
      'bicubic',
    );
    expect([...changed.get('base-buf')!]).toEqual([...expected]);
  });

  it('with resample off only changes the PPI', () => {
    const { doc, buffers } = fixture();
    const { doc: out, buffers: changed } = imageSize(doc, buffers, {
      width: 999,
      height: 999,
      ppi: 300,
      resample: false,
      method: 'bicubic',
    });
    expect(out.ppi).toBe(300);
    expect([out.width, out.height]).toEqual([10, 8]);
    expect(out.layers).toBe(doc.layers);
    expect(out.guides).toBe(doc.guides);
    expect(out.selection).toBe(doc.selection);
    expect(changed.size).toBe(0);
  });

  it('rejects sizes out of range and a non-positive PPI', () => {
    const { doc, buffers } = fixture();
    const base = { ppi: 72, resample: true, method: 'nearest' as const };
    expect(() => imageSize(doc, buffers, { ...base, width: 0, height: 8 })).toThrow(RangeError);
    expect(() => imageSize(doc, buffers, { ...base, width: 16385, height: 8 })).toThrow(RangeError);
    expect(() => imageSize(doc, buffers, { ...base, width: 10, height: 8, ppi: 0 })).toThrow(
      RangeError,
    );
  });
});

describe('rotateCanvas', () => {
  it('90° CW permutes every buffer exactly and transforms offsets, guides and the selection', () => {
    const { doc, buffers } = fixture();
    const before = snapshot(buffers);
    const { doc: out, buffers: changed } = rotateCanvas(doc, buffers, '90cw');

    expect([out.width, out.height]).toEqual([8, 10]);
    expect(findPixel(out, 'base')).toMatchObject({ width: 8, height: 10, offsetX: 0, offsetY: 0 });
    expect(findPixel(out, 'big')).toMatchObject({ width: 8, height: 12, offsetX: 0, offsetY: -5 });
    expect(findPixel(out, 'far')).toMatchObject({ width: 3, height: 3, offsetX: 3, offsetY: 20 });
    expect(findPixel(out, 'inner')).toMatchObject({ width: 4, height: 4, offsetX: 2, offsetY: 3 });

    const base = changed.get('base-buf')!;
    expect(pixelAt(base, 8, 0, 0)).toEqual([0, 7, 1, 255]);
    expect(pixelAt(base, 8, 7, 9)).toEqual([9, 0, 1, 255]);
    const big = changed.get('big-buf')!;
    expect(pixelAt(big, 8, 0, 0)).toEqual([0, 7, 2, 255]);
    expect(changed.get('base-mask')![0]).toBe(70);
    expect(changed.get('base-mask')![79]).toBe(9);
    expect(changed.get('group-mask')!.length).toBe(80);

    expect(out.guides).toEqual([
      { id: 'g1', axis: 'y', position: 4.5 },
      { id: 'g2', axis: 'y', position: 1 },
      { id: 'g3', axis: 'x', position: 1 },
      { id: 'g4', axis: 'x', position: 6 },
    ]);
    expect(out.selection).toMatchObject({
      width: 8,
      height: 10,
      bounds: { x: 1, y: 1, width: 6, height: 8 },
    });
    expect(snapshot(buffers)).toEqual(before);
    expect(doc.width).toBe(10);
  });

  it('four successive 90° CW rotations return the byte-identical document and buffers', () => {
    const { doc, buffers } = fixture();
    const before = snapshot(buffers);
    let current = doc;
    let store = buffers;
    for (let i = 0; i < 4; i++) {
      const step = rotateCanvas(current, store, '90cw');
      store = mergeBuffers(store, step.buffers);
      current = step.doc;
    }
    expect(current).toEqual(doc);
    expect(snapshot(store)).toEqual(before);
  });

  it('90° CCW is the exact inverse of 90° CW, and 180° is self-inverse', () => {
    const { doc, buffers } = fixture();
    const cw = rotateCanvas(doc, buffers, '90cw');
    const back = rotateCanvas(cw.doc, mergeBuffers(buffers, cw.buffers), '90ccw');
    expect(back.doc).toEqual(doc);
    expect(snapshot(mergeBuffers(mergeBuffers(buffers, cw.buffers), back.buffers))).toEqual(
      snapshot(buffers),
    );

    const half = rotateCanvas(doc, buffers, '180');
    const halfBack = rotateCanvas(half.doc, mergeBuffers(buffers, half.buffers), '180');
    expect(halfBack.doc).toEqual(doc);
  });
});

describe('flipCanvas', () => {
  for (const axis of ['horizontal', 'vertical'] as const) {
    it(`${axis} flips are exact and self-inverse`, () => {
      const { doc, buffers } = fixture();
      const before = snapshot(buffers);
      const once = flipCanvas(doc, buffers, axis);
      const firstPixel = pixelAt(once.buffers.get('base-buf')!, 10, 0, 0);
      expect(firstPixel).toEqual(axis === 'horizontal' ? [9, 0, 1, 255] : [0, 7, 1, 255]);
      const storeOnce = mergeBuffers(buffers, once.buffers);
      const twice = flipCanvas(once.doc, storeOnce, axis);
      const storeTwice = mergeBuffers(storeOnce, twice.buffers);
      expect(twice.doc).toEqual(doc);
      expect(snapshot(storeTwice)).toEqual(before);
      expect(snapshot(buffers)).toEqual(before);
    });
  }

  it('maps layer placement and guides for a horizontal flip', () => {
    const { doc, buffers } = fixture();
    const { doc: out } = flipCanvas(doc, buffers, 'horizontal');
    expect(findPixel(out, 'big')).toMatchObject({ width: 12, height: 8, offsetX: 3, offsetY: 0 });
    expect(findPixel(out, 'far')).toMatchObject({ offsetX: -13, offsetY: 2 });
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: 3, offsetY: 2 });
    expect(out.guides).toEqual([
      { id: 'g1', axis: 'x', position: 5.5 },
      { id: 'g2', axis: 'x', position: 9 },
      { id: 'g3', axis: 'y', position: 7 },
      { id: 'g4', axis: 'y', position: 2 },
    ]);
  });
});

/** 10×8 flat fixture with content at x 3..6, y 2..4 over transparency or a white ground. */
function trimFixture(kind: 'transparent' | 'white', withContent = true): Fixture {
  const doc0 = createDocument({ name: 'Trim', width: 10, height: 8, id: 'trim-doc' });
  const base = pixel('base');
  const pixels = new Uint8ClampedArray(10 * 8 * 4);
  if (kind === 'white') {
    for (let i = 0; i < pixels.length; i += 4) pixels.set([255, 255, 255, 255], i);
  }
  if (withContent) {
    for (let y = 2; y < 5; y++) {
      for (let x = 3; x < 7; x++) pixels.set([x, y, 200, 255], (y * 10 + x) * 4);
    }
  }
  const doc: Document = {
    ...doc0,
    layers: [base],
    activeLayerId: 'base',
    selectedLayerIds: ['base'],
  };
  return { doc: deepFreeze(doc), buffers: new Map([['base-buf', pixels]]) };
}

const ALL_SIDES = { top: true, bottom: true, left: true, right: true } as const;

describe('trim', () => {
  it('trims transparent border rows and columns from the flattened composite', () => {
    const { doc, buffers } = trimFixture('transparent');
    const before = snapshot(buffers);
    const { doc: out, buffers: changed } = trim(doc, buffers, {
      basedOn: 'transparent',
      ...ALL_SIDES,
    });
    expect([out.width, out.height]).toEqual([4, 3]);
    expect(findPixel(out, 'base')).toMatchObject({ width: 4, height: 3, offsetX: 0, offsetY: 0 });
    expect(pixelAt(changed.get('base-buf')!, 4, 0, 0)).toEqual([3, 2, 200, 255]);
    expect(pixelAt(changed.get('base-buf')!, 4, 3, 2)).toEqual([6, 4, 200, 255]);
    expect(snapshot(buffers)).toEqual(before);
  });

  it('trims only the enabled sides', () => {
    const { doc, buffers } = trimFixture('transparent');
    const { doc: out, buffers: changed } = trim(doc, buffers, {
      basedOn: 'transparent',
      top: false,
      bottom: false,
      left: true,
      right: true,
    });
    expect([out.width, out.height]).toEqual([4, 8]);
    expect(findPixel(out, 'base')).toMatchObject({ width: 4, height: 8, offsetX: 0, offsetY: 0 });
    expect(pixelAt(changed.get('base-buf')!, 4, 0, 2)).toEqual([3, 2, 200, 255]);
  });

  it('trims pixels exactly matching the top-left pixel colour', () => {
    const { doc, buffers } = trimFixture('white');
    const { doc: out } = trim(doc, buffers, { basedOn: 'top-left-pixel', ...ALL_SIDES });
    expect([out.width, out.height]).toEqual([4, 3]);
  });

  it('is a no-op when there is nothing to trim or the whole canvas is uniform', () => {
    const opaque = trimFixture('white');
    const unchanged = trim(opaque.doc, opaque.buffers, {
      basedOn: 'transparent',
      ...ALL_SIDES,
    });
    expect(unchanged.doc).toBe(opaque.doc);
    expect(unchanged.buffers.size).toBe(0);

    const empty = trimFixture('transparent', false);
    const whole = trim(empty.doc, empty.buffers, { basedOn: 'transparent', ...ALL_SIDES });
    expect(whole.doc).toBe(empty.doc);
    expect(whole.buffers.size).toBe(0);
  });
});

describe('revealAll', () => {
  it('grows the canvas to all pixel-layer bounds, including hidden and grouped layers', () => {
    const baseFixture = fixture();
    const layers = baseFixture.doc.layers.map((layer) =>
      layer.id === 'far' ? { ...layer, visible: false } : layer,
    );
    const doc = deepFreeze({ ...baseFixture.doc, layers });
    const { buffers } = baseFixture;
    const before = snapshot(buffers);

    const { doc: out, buffers: changed } = revealAll(doc, buffers);
    expect([out.width, out.height]).toEqual([28, 8]);
    // Union: x −5..23, y 0..8, so every offset shifts by (+5, 0).
    expect(findPixel(out, 'base')).toMatchObject({ width: 10, height: 8, offsetX: 5, offsetY: 0 });
    expect(findPixel(out, 'big')).toMatchObject({ width: 12, height: 8, offsetX: 0, offsetY: 0 });
    expect(findPixel(out, 'far')).toMatchObject({ width: 3, height: 3, offsetX: 25, offsetY: 2 });
    expect(findPixel(out, 'inner')).toMatchObject({ offsetX: 8, offsetY: 2 });
    expect([...changed.keys()].sort()).toEqual(['base-mask', 'group-mask']);
    for (const id of ['base-buf', 'big-buf', 'far-buf', 'inner-buf']) {
      expect(changed.has(id)).toBe(false);
    }
    const mask = changed.get('base-mask')!;
    expect(mask.length).toBe(28 * 8);
    expect(mask[0]).toBe(255);
    expect(mask[5]).toBe(0);
    expect(mask[15]).toBe(255);
    expect(out.guides).toEqual([
      { id: 'g1', axis: 'x', position: 9.5 },
      { id: 'g2', axis: 'x', position: 6 },
      { id: 'g3', axis: 'y', position: 7 },
      { id: 'g4', axis: 'y', position: 2 },
    ]);
    expect(out.selection).toMatchObject({
      width: 28,
      height: 8,
      bounds: { x: 6, y: 1, width: 8, height: 6 },
    });
    expect(snapshot(buffers)).toEqual(before);
  });

  it('is a no-op when every pixel layer is already inside the canvas', () => {
    const doc0 = createDocument({ name: 'Inside', width: 10, height: 8, id: 'inside' });
    const base = pixel('base');
    const doc = deepFreeze({ ...doc0, layers: [base] });
    const buffers = new Map<BufferId, Pixels>([['base-buf', rgba(10, 8)]]);
    const result = revealAll(doc, buffers);
    expect(result.doc).toBe(doc);
    expect(result.buffers.size).toBe(0);
  });
});
