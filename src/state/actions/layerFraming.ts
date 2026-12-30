import { createId, findLayer, isValidDocumentSize, updateLayer } from '../../core/document/ops';
import type { Document, LayerId, PixelLayer, PixelLayerFraming } from '../../core/document/types';
import { extractRegion, type Pixels } from '../../core/document/imageOps';
import {
  handleTransformRequest,
  type TransformRequest,
} from '../../core/geometry/transformRequest';
import { getAppStore, type AppStore } from '../store';
import { commitStructure, removedBuffers } from './layers';
import { isMoving } from './move';
import { isQuickMaskState } from './selection';
import { hasTransformWork, transformInWorker } from './transform';

export interface LayerFrameSettings {
  left: number;
  top: number;
  right: number;
  bottom: number;
  panX: number;
  panY: number;
  zoom: number;
}

export const DEFAULT_LAYER_FRAME: Readonly<LayerFrameSettings> = {
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  panX: 0,
  panY: 0,
  zoom: 1,
};

export function layerFrameSettings(layer: PixelLayer): Readonly<LayerFrameSettings> {
  const framing = layer.framing;
  if (!framing) return DEFAULT_LAYER_FRAME;
  const { crop, source, panX, panY, zoom } = framing;
  return {
    left: crop.x,
    top: crop.y,
    right: source.width - crop.x - crop.width,
    bottom: source.height - crop.y - crop.height,
    panX,
    panY,
    zoom,
  };
}

export function sameLayerFrame(a: Readonly<LayerFrameSettings>, b: Readonly<LayerFrameSettings>) {
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.right === b.right &&
    a.bottom === b.bottom &&
    a.panX === b.panX &&
    a.panY === b.panY &&
    a.zoom === b.zoom
  );
}

function validFrame(
  settings: Readonly<LayerFrameSettings>,
  source: { width: number; height: number },
) {
  const { left, top, right, bottom, panX, panY, zoom } = settings;
  return (
    [left, top, right, bottom].every((edge) => Number.isInteger(edge) && edge >= 0) &&
    isValidDocumentSize(source.width - left - right) &&
    isValidDocumentSize(source.height - top - bottom) &&
    Number.isFinite(panX) &&
    Number.isFinite(panY) &&
    Math.abs(panX) <= source.width &&
    Math.abs(panY) <= source.height &&
    Number.isFinite(zoom) &&
    zoom >= 0.01 &&
    zoom <= 100
  );
}

function target(id: LayerId, store: AppStore): { doc: Document; layer: PixelLayer } | null {
  const state = store.getState();
  const doc =
    state.activeDocumentId === null ? undefined : state.documents[state.activeDocumentId]?.doc;
  if (doc?.activeLayerId !== id || isQuickMaskState(state)) return null;
  const layer = findLayer(doc.layers, id);
  return layer?.kind === 'pixel' && !layer.text && !layer.locked ? { doc, layer } : null;
}

async function extractCrop(
  pixels: Pixels,
  width: number,
  crop: PixelLayerFraming['crop'],
  signal: AbortSignal,
) {
  const rowBytes = crop.width * 4;
  const bandHeight = Math.max(1, Math.floor((2 * 1024 * 1024) / rowBytes));
  if (crop.height <= bandHeight) return extractRegion(pixels, width, 4, crop);

  // Keep straight RGBA bytes at every alpha value and yield between large row copies.
  const output = new Uint8ClampedArray(rowBytes * crop.height);
  for (let row = 0; row < crop.height; row += bandHeight) {
    signal.throwIfAborted();
    const band = { ...crop, y: crop.y + row, height: Math.min(bandHeight, crop.height - row) };
    output.set(extractRegion(pixels, width, 4, band), row * rowBytes);
    if (row + bandHeight < crop.height)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return output;
}

async function renderFrame(framing: PixelLayerFraming, pixels: Pixels, signal: AbortSignal) {
  const { crop, source, panX, panY, zoom } = framing;
  const untransformed = panX === 0 && panY === 0 && zoom === 1;
  if (untransformed && crop.width === source.width && crop.height === source.height) {
    // Both buffer ids can refer to the same immutable bytes. Reset preserves even RGB at alpha 0.
    return pixels;
  }

  if (untransformed) return extractCrop(pixels, source.width, crop, signal);

  const background = typeof Worker !== 'undefined' && pixels.byteLength > 64 * 1024;

  const request: TransformRequest = {
    kind: 'render',
    layer: { width: crop.width, height: crop.height, offsetX: crop.x, offsetY: crop.y },
    source: {
      width: source.width,
      height: source.height,
      pixels: new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length),
    },
    sourceRect: { x: 0, y: 0, width: source.width, height: source.height },
    base: null,
    selection: null,
    fields: {
      x: source.width / 2 + panX,
      y: source.height / 2 + panY,
      scaleX: zoom,
      scaleY: zoom,
      angle: 0,
    },
    method: 'bilinear',
  };
  const rendered = background
    ? await transformInWorker(request, signal)
    : handleTransformRequest(request);
  return rendered.kind === 'render' ? rendered.value.pixels : null;
}

const jobs = new WeakMap<AppStore, AbortController>();

/** Applies the whole frame in one undo step, with the original retained from the first edit. */
export async function applyLayerFrame(
  id: LayerId,
  settings: Readonly<LayerFrameSettings>,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  const active = target(id, store);
  if (!active || isMoving() || hasTransformWork()) return false;
  const { doc, layer } = active;
  const previous = layer.framing;
  const source = previous?.source ?? {
    buffer: createId(),
    width: layer.width,
    height: layer.height,
  };
  if (!validFrame(settings, source) || sameLayerFrame(settings, layerFrameSettings(layer)))
    return false;

  const buffers = store.getState().bufferStore;
  const display = buffers.get(layer.buffer);
  const inputId = previous?.source.buffer ?? layer.buffer;
  const input = buffers.get(inputId);
  if (!display || input?.length !== source.width * source.height * 4) return false;

  const { left, top, right, bottom, panX, panY, zoom } = settings;
  const crop = {
    x: left,
    y: top,
    width: source.width - left - right,
    height: source.height - top - bottom,
  };
  const framing = { source, crop, panX, panY, zoom };
  const current = () => {
    const next = store.getState();
    return (
      next.activeDocumentId === doc.id &&
      next.documents[doc.id]?.doc === doc &&
      next.bufferStore.get(layer.buffer) === display &&
      next.bufferStore.get(inputId) === input &&
      !isQuickMaskState(next)
    );
  };

  jobs.get(store)?.abort();
  const job = new AbortController();
  jobs.set(store, job);
  const unsubscribe = store.subscribe(() => {
    if (!current()) job.abort();
  });
  try {
    const pixels = await renderFrame(framing, input, job.signal);
    if (job.signal.aborted || !current() || !pixels || isMoving() || hasTransformWork())
      return false;

    const buffer = createId();
    const after = updateLayer(doc, id, {
      framing,
      buffer,
      width: crop.width,
      height: crop.height,
      offsetX: layer.offsetX - (previous?.crop.x ?? 0) + crop.x,
      offsetY: layer.offsetY - (previous?.crop.y ?? 0) + crop.y,
    });
    const added = new Map([[buffer, pixels]]);
    if (!previous) added.set(source.buffer, input);
    unsubscribe();
    return commitStructure(store, 'Frame Layer', doc, after, {
      added,
      removed: removedBuffers(store, doc, after),
      countAdded: true,
    });
  } catch (error) {
    if (!job.signal.aborted) console.warn('Layer framing failed', error);
    return false;
  } finally {
    unsubscribe();
    if (jobs.get(store) === job) jobs.delete(store);
  }
}

/** Removes the editable frame without changing the display pixels. Undo restores its source. */
export function bakeLayerFrame(id: LayerId, store: AppStore = getAppStore()): boolean {
  const active = target(id, store);
  if (!active?.layer.framing) return false;
  const { doc } = active;
  const after = updateLayer(doc, id, { framing: undefined });
  return commitStructure(store, 'Bake Layer Frame', doc, after, {
    removed: removedBuffers(store, doc, after),
  });
}
