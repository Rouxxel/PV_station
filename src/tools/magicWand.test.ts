import { describe, expect, it } from 'vitest';
import { compositeDocument } from '../core/compositing/reference';
import {
  adjustmentLayer,
  buffersOf,
  documentOf,
  groupLayer,
  pixelLayer,
  solidRgba,
} from '../test/fixtures/compositing/builders';
import { compositeSource, layerSource, wandSource } from './magicWand';

describe('magic wand sample sources', () => {
  it('places a layer in document space, clipped, transparent outside its bounds', () => {
    const layer = pixelLayer('a', { width: 3, height: 2, offsetX: -1, offsetY: 1 });
    const buffers = buffersOf({ 'a-pixels': solidRgba(3, 2, [10, 20, 30, 255]) });
    const out = layerSource(layer, buffers, 4, 4)!;
    const opaque: number[] = [];
    for (let p = 0; p < 16; p++) if (out[p * 4 + 3] === 255) opaque.push(p);
    // Columns 0–1 of rows 1–2.
    expect(opaque).toEqual([4, 5, 8, 9]);
    expect([...out.subarray(16, 20)]).toEqual([10, 20, 30, 255]);
  });

  it('returns null for a missing buffer or a non-pixel active layer', () => {
    const doc = { ...documentOf(2, 2, [adjustmentLayer('adj')]), activeLayerId: 'adj' };
    expect(wandSource(doc, new Map(), 'current')).toBeNull();
    expect(layerSource(pixelLayer('x', { width: 2, height: 2 }), new Map(), 2, 2)).toBeNull();
  });

  it('uses the straight composite for All Layers and caches it while pixels are unchanged', () => {
    const layer = pixelLayer('a', { width: 2, height: 2, opacity: 0.5 });
    const doc = documentOf(2, 2, [layer]);
    const buffers = buffersOf({ 'a-pixels': solidRgba(2, 2, [200, 100, 0, 255]) });
    const first = compositeSource(doc, buffers)!;
    expect([...first]).toEqual([...compositeDocument(doc, buffers).toStraightRgba8()]);
    // A selection change keeps the layer tree: same composite object.
    expect(compositeSource({ ...doc, selection: null }, buffers)).toBe(first);
    // A replaced buffer invalidates the cache.
    buffers.set('a-pixels', solidRgba(2, 2, [0, 0, 0, 255]));
    expect(compositeSource(doc, buffers)).not.toBe(first);
  });

  it('uses the All Layers composite for grouped documents', () => {
    const doc = documentOf(2, 2, [groupLayer('group', [pixelLayer('a', { width: 2, height: 2 })])]);
    const buffers = buffersOf({ 'a-pixels': solidRgba(2, 2, [10, 20, 30, 255]) });
    expect(wandSource(doc, buffers, 'all')).toEqual(
      compositeDocument(doc, buffers).toStraightRgba8(),
    );
  });
});
