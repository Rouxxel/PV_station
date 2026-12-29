// Eyedropper (I): click samples into the foreground colour, Alt-click into the background;
// dragging keeps sampling. Samples come from the CPU reference compositor (All Layers) or the
// active pixel layer's own straight RGBA (Current Layer), so results are exact and independent
// of the GPU.
//
// Averaging: the window (Point, 3×3, 5×5 or 11×11, clipped at the document edges) is averaged
// alpha-weighted, i.e. colour = Σ(c·a) / Σa: transparent pixels contribute nothing and
// half-transparent ones count proportionally. A fully transparent window (Σa = 0) leaves the
// colour unchanged, as does a click outside the document.

import { formatHex } from '../core/color/convert';
import {
  compositeDocument,
  NotYetSupportedError,
  type PixelBuffers,
} from '../core/compositing/reference';
import { findLayer } from '../core/document/ops';
import type { Document, PixelLayer, Rect } from '../core/document/types';
import type { Tool, ToolContext, ToolOptionValues, ToolPointer } from './types';

export type SampleSource = 'all' | 'current';

export interface SampleOptions {
  /** Window side in pixels: 1 (Point), 3, 5 or 11. */
  size: number;
  source: SampleSource;
}

export const SAMPLE_SIZES = [1, 3, 5, 11] as const;

/** The sample window around document pixel (x, y), clipped to the document; null outside it. */
export function sampleRect(doc: Document, x: number, y: number, size: number): Rect | null {
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  if (cx < 0 || cy < 0 || cx >= doc.width || cy >= doc.height) return null;
  const radius = Math.floor(size / 2);
  const x0 = Math.max(0, cx - radius);
  const y0 = Math.max(0, cy - radius);
  const x1 = Math.min(doc.width, cx + radius + 1);
  const y1 = Math.min(doc.height, cy + radius + 1);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Alpha-weighted mean of premultiplied [0,1] samples, as `#rrggbb`; null when all transparent. */
function averagePremultiplied(sums: [number, number, number, number]): string | null {
  const [r, g, b, a] = sums;
  if (a <= 0) return null;
  // Snap away float noise first, so an exact .5 mean rounds half up like the 8-bit maths.
  const channel = (sum: number) => Math.round((sum / a) * 255 * 1e6) / 1e6;
  return formatHex({ r: channel(r), g: channel(g), b: channel(b) });
}

function sampleComposite(doc: Document, buffers: PixelBuffers, rect: Rect): string | null {
  let premultiplied: Float64Array;
  try {
    premultiplied = compositeDocument(doc, buffers, { rect }).premultiplied;
  } catch (error) {
    // Groups, clipping and adjustment layers are not in the reference compositor yet.
    if (error instanceof NotYetSupportedError) return null;
    throw error;
  }
  const sums: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < premultiplied.length; i += 4) {
    for (let c = 0; c < 4; c++) sums[c]! += premultiplied[i + c]!;
  }
  return averagePremultiplied(sums);
}

/** The layer's own straight RGBA: no opacity, mask or blending; outside its bounds = transparent. */
function sampleLayer(layer: PixelLayer, buffers: PixelBuffers, rect: Rect): string | null {
  const pixels = buffers.get(layer.buffer);
  if (!pixels || pixels.length < layer.width * layer.height * 4) return null;
  const sums: [number, number, number, number] = [0, 0, 0, 0];
  const x0 = Math.max(rect.x, layer.offsetX);
  const y0 = Math.max(rect.y, layer.offsetY);
  const x1 = Math.min(rect.x + rect.width, layer.offsetX + layer.width);
  const y1 = Math.min(rect.y + rect.height, layer.offsetY + layer.height);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = ((y - layer.offsetY) * layer.width + (x - layer.offsetX)) * 4;
      const a = pixels[i + 3]! / 255;
      sums[0] += (pixels[i]! / 255) * a;
      sums[1] += (pixels[i + 1]! / 255) * a;
      sums[2] += (pixels[i + 2]! / 255) * a;
      sums[3] += a;
    }
  }
  return averagePremultiplied(sums);
}

/**
 * The colour sampled at document point (x, y), or null when nothing can be sampled (outside the
 * document, fully transparent window, no active pixel layer for Current Layer, or a layer kind
 * the CPU compositor does not support yet).
 */
export function sampleColor(
  doc: Document,
  buffers: PixelBuffers,
  x: number,
  y: number,
  options: SampleOptions,
): string | null {
  const rect = sampleRect(doc, x, y, options.size);
  if (!rect) return null;
  if (options.source === 'all') return sampleComposite(doc, buffers, rect);
  const layer = doc.activeLayerId === null ? undefined : findLayer(doc.layers, doc.activeLayerId);
  if (!layer || layer.kind !== 'pixel') return null;
  return sampleLayer(layer, buffers, rect);
}

/** Resolve the same sample window and layer source for hover and picking. */
export function sampleToolColor(
  doc: Document,
  buffers: PixelBuffers,
  x: number,
  y: number,
  options: ToolOptionValues,
): string | null {
  const size = Number(options.sampleSize);
  return sampleColor(doc, buffers, x, y, {
    size: SAMPLE_SIZES.includes(size as (typeof SAMPLE_SIZES)[number]) ? size : 1,
    source: options.sampleLayers === 'current' ? 'current' : 'all',
  });
}

/** The slot the current gesture samples into, fixed at pointer down (Alt = background). */
let gesture: { pointerId: number; slot: 'fg' | 'bg' } | null = null;

function sampleInto(p: ToolPointer, ctx: ToolContext): void {
  if (!gesture) return;
  const store = ctx.actions.store;
  const colour = sampleToolColor(
    ctx.doc,
    store.getState().bufferStore,
    p.docX,
    p.docY,
    ctx.options,
  );
  if (colour === null) return;
  // Written directly rather than through `state/actions/colors`: that module registers its
  // shortcuts at import, and tool modules load while the shortcut table initialises (a cycle).
  // `formatHex` already yields the store's normalised lower-case `#rrggbb`.
  const { colors } = store.getState();
  if (colors[gesture.slot] === colour) return;
  store.setState({ colors: { ...colors, [gesture.slot]: colour } });
}

export const tool: Tool = {
  id: 'eyedropper',
  label: 'Eyedropper',
  shortcut: { keys: 'I', context: 'canvas' },
  cursor: 'var(--eyedropper-cursor, crosshair)',
  icon: 'eyedropper',
  optionsSchema: [
    {
      type: 'select',
      key: 'sampleSize',
      label: 'Sample Size',
      choices: [
        { value: '1', label: 'Point' },
        { value: '3', label: '3 × 3 Average' },
        { value: '5', label: '5 × 5 Average' },
        { value: '11', label: '11 × 11 Average' },
      ],
      default: '1',
    },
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
  onDeactivate() {
    gesture = null;
  },
  onPointerDown(p, ctx) {
    if ((p.buttons & 1) === 0 && p.pointerType === 'mouse') return;
    gesture = { pointerId: p.pointerId, slot: p.altKey ? 'bg' : 'fg' };
    sampleInto(p, ctx);
  },
  onPointerMove(p, ctx) {
    if (!gesture || p.pointerId !== gesture.pointerId) return;
    sampleInto(p, ctx);
  },
  onPointerUp(p) {
    if (gesture?.pointerId === p.pointerId) gesture = null;
  },
};
