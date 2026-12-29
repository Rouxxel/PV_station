import {
  compositeDocument,
  NotYetSupportedError,
  type PixelBuffers,
} from '../compositing/reference';
import { findLayer } from '../document/ops';
import type { Document, PixelLayer } from '../document/types';

export type WandSampleSource = 'all' | 'current';

interface CompositeCache {
  layers: Document['layers'];
  width: number;
  height: number;
  buffers: PixelBuffers;
  /** The buffer arrays the composite was computed from (buffers are replaced, never mutated). */
  arrays: unknown[];
  rgba: Uint8ClampedArray | null;
}

let cache: CompositeCache | null = null;

function bufferArrays(buffers: PixelBuffers): unknown[] {
  return [...buffers.values()];
}

function cacheValid(c: CompositeCache, doc: Document, buffers: PixelBuffers): boolean {
  if (c.layers !== doc.layers || c.width !== doc.width || c.height !== doc.height) return false;
  if (c.buffers !== buffers) return false;
  const arrays = bufferArrays(buffers);
  return arrays.length === c.arrays.length && arrays.every((a, i) => a === c.arrays[i]);
}

/** The composite of the visible document as straight RGBA8, or null when not supported yet. */
export function compositeSource(doc: Document, buffers: PixelBuffers): Uint8ClampedArray | null {
  if (cache && cacheValid(cache, doc, buffers)) return cache.rgba;
  let rgba: Uint8ClampedArray | null;
  try {
    rgba = compositeDocument(doc, buffers).toStraightRgba8();
  } catch (error) {
    if (!(error instanceof NotYetSupportedError)) throw error;
    rgba = null;
  }
  cache = {
    layers: doc.layers,
    width: doc.width,
    height: doc.height,
    buffers,
    arrays: bufferArrays(buffers),
    rgba,
  };
  return rgba;
}

/** A pixel layer's own straight RGBA placed in a transparent document-sized buffer. */
export function layerSource(
  layer: PixelLayer,
  buffers: PixelBuffers,
  width: number,
  height: number,
): Uint8ClampedArray | null {
  const pixels = buffers.get(layer.buffer);
  if (!pixels || pixels.length < layer.width * layer.height * 4) return null;
  const out = new Uint8ClampedArray(width * height * 4);
  const x0 = Math.max(0, layer.offsetX);
  const y0 = Math.max(0, layer.offsetY);
  const x1 = Math.min(width, layer.offsetX + layer.width);
  const y1 = Math.min(height, layer.offsetY + layer.height);
  if (x1 <= x0) return out;
  for (let y = y0; y < y1; y++) {
    const from = ((y - layer.offsetY) * layer.width + (x0 - layer.offsetX)) * 4;
    out.set(pixels.subarray(from, from + (x1 - x0) * 4), (y * width + x0) * 4);
  }
  return out;
}

/** The straight RGBA8 the wand samples (document-sized), or null when nothing can be sampled. */
export function wandSource(
  doc: Document,
  buffers: PixelBuffers,
  source: WandSampleSource,
): Uint8ClampedArray | null {
  if (source === 'all') return compositeSource(doc, buffers);
  const layer = doc.activeLayerId === null ? undefined : findLayer(doc.layers, doc.activeLayerId);
  if (!layer || layer.kind !== 'pixel') return null;
  return layerSource(layer, buffers, doc.width, doc.height);
}
