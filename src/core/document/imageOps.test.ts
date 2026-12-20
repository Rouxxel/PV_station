import { describe, expect, it } from 'vitest';
import { clipToCanvas, crop, extractRegion, type Pixels } from './imageOps';
import { createDocument } from './ops';
import type { AdjustmentLayer, BufferId, Document, GroupLayer, Layer, PixelLayer } from './types';
import { defaultExposureParams } from '../adjustments/types';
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
