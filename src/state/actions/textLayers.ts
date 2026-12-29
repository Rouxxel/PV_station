import { createId, findLayer, setActiveLayer, updateLayer } from '../../core/document/ops';
import { insertAt, parentOf } from '../../core/document/tree';
import type { LayerId, PixelLayer, TextLayerData } from '../../core/document/types';
import { rasterizeText } from '../../io/textRasterizer';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';
import { commitStructure, updateBuffers } from './layers';

export interface CreateTextLayerOptions {
  name?: string;
  offsetX?: number;
  offsetY?: number;
  signal?: AbortSignal;
}

function activeEntry(store: AppStore) {
  const { activeDocumentId, documents } = store.getState();
  return activeDocumentId === null ? undefined : documents[activeDocumentId];
}

async function renderWhileCurrent(
  text: TextLayerData,
  stillCurrent: () => boolean,
  store: AppStore,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return null;
  const job = new AbortController();
  const renderSignal = signal ? AbortSignal.any([signal, job.signal]) : job.signal;
  const unsubscribe = store.subscribe(() => {
    if (!stillCurrent()) job.abort();
  });
  try {
    const raster = await rasterizeText(text, renderSignal);
    return renderSignal.aborted || !stillCurrent() ? null : raster;
  } catch {
    return null;
  } finally {
    unsubscribe();
  }
}

/** Rasterizes and inserts a selected editable pixel layer as one history entry. */
export async function createTextLayer(
  source: TextLayerData,
  options: CreateTextLayerOptions = {},
  store: AppStore = getAppStore(),
): Promise<LayerId | null> {
  const entry = activeEntry(store);
  if (!entry) return null;
  const { doc, history } = entry;
  const { name = 'Text', offsetX = 0, offsetY = 0, signal } = options;
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return null;
  const text = structuredClone(source);
  const stillCurrent = () => {
    const current = activeEntry(store);
    return current?.doc === doc && current.history === history;
  };
  const raster = await renderWhileCurrent(text, stillCurrent, store, signal);
  if (!raster || signal?.aborted || !stillCurrent()) return null;
  const { width, height, pixels } = raster;
  const layer: PixelLayer = {
    id: createId(),
    kind: 'pixel',
    name,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: createId(),
    width,
    height,
    offsetX,
    offsetY,
    text,
  };
  const parent = doc.activeLayerId === null ? null : parentOf(doc.layers, doc.activeLayerId);
  const siblings = parent?.children ?? doc.layers;
  const activeIndex = siblings.findIndex((item) => item.id === doc.activeLayerId);
  const index = activeIndex === -1 ? siblings.length : activeIndex + 1;
  const after = setActiveLayer(insertAt(doc, layer, parent?.id ?? null, index), layer.id);
  const added = new Map([[layer.buffer, pixels]]);
  return commitStructure(store, 'New Text Layer', doc, after, { added, countAdded: true })
    ? layer.id
    : null;
}

const pendingEdits = new WeakMap<PixelLayer, AbortController>();

/** Replaces the saved bitmap and editable source together. Returns false if the render is discarded. */
export async function updateTextLayer(
  id: LayerId,
  source: TextLayerData,
  store: AppStore = getAppStore(),
  signal?: AbortSignal,
): Promise<boolean> {
  const entry = activeEntry(store);
  if (!entry) return false;
  const layer = findLayer(entry.doc.layers, id);
  if (layer?.kind !== 'pixel' || !layer.text || layer.locked || signal?.aborted) return false;
  const previousPixels = store.getState().bufferStore.get(layer.buffer);
  if (!previousPixels) return false;

  const text = structuredClone(source);
  const job = new AbortController();
  pendingEdits.get(layer)?.abort();
  pendingEdits.set(layer, job);
  const renderSignal = signal ? AbortSignal.any([signal, job.signal]) : job.signal;
  const stillCurrent = () => {
    const current = activeEntry(store);
    return (
      current?.history === entry.history &&
      findLayer(current.doc.layers, id) === layer &&
      store.getState().bufferStore.get(layer.buffer) === previousPixels
    );
  };
  try {
    const raster = await renderWhileCurrent(text, stillCurrent, store, renderSignal);
    if (!raster || renderSignal.aborted || !stillCurrent()) return false;
    const { width, height, pixels } = raster;
    const before = { text: layer.text, width: layer.width, height: layer.height };
    return commit(
      {
        label: 'Edit Text Layer',
        bytes: previousPixels.byteLength + pixels.byteLength,
        apply(doc) {
          const next = updateLayer(doc, id, { text, width, height });
          updateBuffers(store, new Map([[layer.buffer, pixels]]), []);
          return next;
        },
        revert(doc) {
          const next = updateLayer(doc, id, before);
          updateBuffers(store, new Map([[layer.buffer, previousPixels]]), []);
          return next;
        },
      },
      store,
    );
  } finally {
    if (pendingEdits.get(layer) === job) pendingEdits.delete(layer);
  }
}
