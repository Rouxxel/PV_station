// Magic Wand (W): a click selects the pixels similar to the clicked one (PRD §2.4).
//
// The sample source is either All Layers (the CPU reference composite of the visible document,
// straight RGBA8) or Current Layer (the active pixel layer's own straight RGBA, placed in
// document space; outside its bounds counts as transparent; no opacity, mask or blending). The
// coverage comes from `floodFill` (tolerance 0–255, contiguous, anti-alias) and is combined into
// the selection through `state/actions/selection` like a marquee: New/Add/Subtract/Intersect,
// with Shift = Add, Alt = Subtract, Shift+Alt = Intersect when a selection exists. One click =
// one undoable `Magic Wand` step.
//
// Large documents: the All Layers composite is cached for as long as the layer tree and the
// pixel buffers are unchanged (selection changes keep `doc.layers`), so repeated Shift/Alt clicks
// on a 4K document composite once.
//
// A click outside the document deselects in New mode and does nothing otherwise. Documents the
// CPU compositor cannot handle yet (groups, clipping, adjustments) are ignored for All Layers.

import {
  compositeDocument,
  NotYetSupportedError,
  type PixelBuffers,
} from '../core/compositing/reference';
import { findLayer } from '../core/document/ops';
import type { Document, PixelLayer } from '../core/document/types';
import { floodFill, MAX_TOLERANCE } from '../core/selection/floodFill';
import { selectionFromAlpha, type SelectionMode } from '../core/selection/selection';
import { activeSelection, applySelectionShape, deselect } from '../state/actions/selection';
import { marqueeMode } from './marquee';
import type { Tool } from './types';

export type WandSampleSource = 'all' | 'current';

export const MAGIC_WAND_LABEL = 'Magic Wand';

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

const MODES: readonly SelectionMode[] = ['new', 'add', 'subtract', 'intersect'];

export const tool: Tool = {
  id: 'magic-wand',
  label: MAGIC_WAND_LABEL,
  shortcut: { keys: 'W', context: 'canvas' },
  cursor: 'crosshair',
  icon: 'magic-wand',
  optionsSchema: [
    {
      type: 'select',
      key: 'mode',
      label: 'Mode',
      choices: [
        { value: 'new', label: 'New' },
        { value: 'add', label: 'Add' },
        { value: 'subtract', label: 'Subtract' },
        { value: 'intersect', label: 'Intersect' },
      ],
      default: 'new',
    },
    {
      type: 'number',
      key: 'tolerance',
      label: 'Tolerance',
      min: 0,
      max: MAX_TOLERANCE,
      step: 1,
      default: 32,
    },
    { type: 'toggle', key: 'antiAlias', label: 'Anti-alias', default: true },
    { type: 'toggle', key: 'contiguous', label: 'Contiguous', default: true },
    {
      type: 'select',
      key: 'sampleLayers',
      label: 'Sample',
      choices: [
        { value: 'all', label: 'All Layers' },
        { value: 'current', label: 'Current Layer' },
      ],
      default: 'all',
    },
  ],
  onPointerDown(p, ctx) {
    if ((p.buttons & 1) === 0 && p.pointerType === 'mouse') return;
    const store = ctx.actions.store;
    const doc = ctx.doc;
    const option = String(ctx.options.mode) as SelectionMode;
    const { mode } = marqueeMode(
      MODES.includes(option) ? option : 'new',
      p.shiftKey,
      p.altKey,
      activeSelection(doc) !== null,
    );
    const x = Math.floor(p.docX);
    const y = Math.floor(p.docY);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) {
      if (mode === 'new') deselect(store);
      return;
    }
    const source: WandSampleSource = ctx.options.sampleLayers === 'current' ? 'current' : 'all';
    const rgba = wandSource(doc, store.getState().bufferStore, source);
    if (!rgba) return;
    const mask = floodFill(rgba, doc.width, doc.height, x, y, {
      tolerance: Number(ctx.options.tolerance),
      contiguous: ctx.options.contiguous !== false,
      antiAlias: ctx.options.antiAlias !== false,
    });
    applySelectionShape(
      selectionFromAlpha(doc.width, doc.height, mask),
      mode,
      0,
      MAGIC_WAND_LABEL,
      store,
    );
  },
};
