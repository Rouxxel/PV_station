import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocument, findLayer } from '../../core/document/ops';
import type { LayerId, TextLayerData } from '../../core/document/types';
import { rasterizeText, type TextRaster } from '../../io/textRasterizer';
import { createAppStore, type AppStore } from '../store';
import { activateDocument, markSaved, openLoadedDocument } from './documents';
import { redo, undo } from './history';
import { renameLayer, updateBuffers } from './layers';
import { createTextLayer, updateTextLayer } from './textLayers';

vi.mock('../../io/textRasterizer', () => ({ rasterizeText: vi.fn() }));

const source: TextLayerData = {
  text: 'Title',
  fontFamily: 'Requested Family',
  fontSize: 10,
  color: [20, 50, 80, 255],
  alignment: 'left',
};
const updated: TextLayerData = {
  ...source,
  text: 'Updated',
  alignment: 'center',
  background: { padding: 2, color: [255, 255, 255, 128] },
};

function openDocument(store: AppStore) {
  const doc = createDocument({ name: 'Text test', width: 100, height: 100 });
  return openLoadedDocument(
    { doc, buffers: new Map(), name: doc.name, filePath: 'C:/text-test.pvs' },
    store,
  );
}

function setup() {
  const store = createAppStore({ storage: null });
  const id = openDocument(store);
  const entry = () => store.getState().documents[id]!;
  return { store, id, entry };
}

function result(width: number, height: number, color: number): TextRaster {
  return {
    width,
    height,
    pixels: new Uint8ClampedArray(width * height * 4).fill(color),
    layout: { fontFamily: 'Space Grotesk Variable', lines: [] },
  };
}

function pendingRaster() {
  let resolve!: (raster: TextRaster) => void;
  const promise = new Promise<TextRaster>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function bitmap(store: AppStore, id: LayerId) {
  const state = store.getState();
  const doc = state.documents[state.activeDocumentId!]!.doc;
  const layer = findLayer(doc.layers, id);
  if (layer?.kind !== 'pixel') throw new Error('Expected a pixel layer');
  return { layer, pixels: state.bufferStore.get(layer.buffer) };
}

beforeEach(() => {
  vi.mocked(rasterizeText)
    .mockReset()
    .mockResolvedValue(result(2, 2, 26));
});

describe('text layer actions', () => {
  it('creates and rerenders text as one step each and undoes/redoes metadata and exact pixels', async () => {
    const { store, entry } = setup();
    const id = (await createTextLayer(source, { name: 'Header', offsetX: 6, offsetY: 10 }, store))!;
    const before = bitmap(store, id);
    expect(entry().history.undoCount).toBe(1);
    expect(entry().doc.activeLayerId).toBe(id);
    expect(entry().dirty).toBe(true);
    expect(before.layer).toMatchObject({
      name: 'Header',
      offsetX: 6,
      offsetY: 10,
      text: source,
      width: 2,
      height: 2,
    });
    expect(before.pixels).toEqual(result(2, 2, 26).pixels);

    const raster = result(3, 4, 145);
    vi.mocked(rasterizeText).mockResolvedValueOnce(raster);
    expect(await updateTextLayer(id, updated, store)).toBe(true);
    const after = bitmap(store, id);
    expect(entry().history.undoCount).toBe(2);
    expect(after.layer).toMatchObject({
      ...before.layer,
      text: updated,
      width: 3,
      height: 4,
    });
    expect(after.pixels).toEqual(raster.pixels);
    expect(undo(store)).toBe(true);
    expect(bitmap(store, id)).toEqual(before);
    expect(undo(store)).toBe(true);
    expect(entry().doc.layers).toEqual([]);
    expect(store.getState().bufferStore.has(before.layer.buffer)).toBe(false);
    expect(redo(store)).toBe(true);
    expect(bitmap(store, id)).toEqual(before);
    expect(redo(store)).toBe(true);
    expect(bitmap(store, id)).toEqual(after);
  });

  it('keeps a Save As name when undoing and redoing a text rerender', async () => {
    const { store, id, entry } = setup();
    const layerId = (await createTextLayer(source, {}, store))!;
    expect(await updateTextLayer(layerId, updated, store)).toBe(true);
    markSaved(id, entry().doc, 'C:/renamed.pvs', 'Renamed project', store);
    expect(undo(store)).toBe(true);
    expect(entry().doc.name).toBe('Renamed project');
    expect(redo(store)).toBe(true);
    expect(entry().doc.name).toBe('Renamed project');
  });

  it('discards a creation if the user switches away, even when they switch back before it completes', async () => {
    const { store, id, entry } = setup();
    const pending = pendingRaster();
    vi.mocked(rasterizeText).mockReturnValueOnce(pending.promise);
    const creating = createTextLayer(source, {}, store);
    const other = openDocument(store);
    activateDocument(id, store);
    pending.resolve(result(4, 4, 155));
    expect(await creating).toBeNull();
    expect(entry().doc.layers).toEqual([]);
    expect(store.getState().documents[other]?.doc.layers).toEqual([]);
    expect(store.getState().bufferStore.size).toBe(0);
  });

  it('discards a rerender after switching documents', async () => {
    const { store, id, entry } = setup();
    const layerId = (await createTextLayer(source, {}, store))!;
    const before = bitmap(store, layerId);
    const pending = pendingRaster();
    vi.mocked(rasterizeText).mockReturnValueOnce(pending.promise);
    const editing = updateTextLayer(layerId, updated, store);
    const other = openDocument(store);
    pending.resolve(result(3, 4, 99));
    expect(await editing).toBe(false);
    expect(store.getState().documents[other]?.doc.layers).toEqual([]);
    activateDocument(id, store);
    expect(bitmap(store, layerId)).toEqual(before);
    expect(entry().history.undoCount).toBe(1);
  });

  it('discards a rerender when either the target metadata or bitmap changes', async () => {
    const { store, entry } = setup();
    const id = (await createTextLayer(source, {}, store))!;
    const before = bitmap(store, id);
    const pending = pendingRaster();
    vi.mocked(rasterizeText).mockReturnValueOnce(pending.promise);
    const editing = updateTextLayer(id, updated, store);
    expect(renameLayer(id, 'Renamed', store)).toBe(true);
    pending.resolve(result(3, 4, 99));
    expect(await editing).toBe(false);
    expect(bitmap(store, id)).toEqual({
      layer: { ...before.layer, name: 'Renamed' },
      pixels: before.pixels,
    });

    const pendingPixels = pendingRaster();
    vi.mocked(rasterizeText).mockReturnValueOnce(pendingPixels.promise);
    const editingPixels = updateTextLayer(id, updated, store);
    const nextPixels = result(2, 2, 60).pixels;
    updateBuffers(store, new Map([[before.layer.buffer, nextPixels]]), []);
    pendingPixels.resolve(result(3, 4, 99));
    expect(await editingPixels).toBe(false);
    expect(bitmap(store, id).pixels).toBe(nextPixels);
    expect(entry().history.undoCount).toBe(2);
  });

  it('preserves the current bitmap on failure or cancellation', async () => {
    const { store, entry } = setup();
    const id = (await createTextLayer(source, {}, store))!;
    const before = bitmap(store, id);
    vi.mocked(rasterizeText).mockRejectedValueOnce(new Error('Canvas unavailable'));
    expect(await updateTextLayer(id, updated, store)).toBe(false);

    const pending = pendingRaster();
    vi.mocked(rasterizeText).mockReturnValueOnce(pending.promise);
    const job = new AbortController();
    const editing = updateTextLayer(id, updated, store, job.signal);
    job.abort();
    pending.resolve(result(3, 4, 99));
    expect(await editing).toBe(false);
    expect(bitmap(store, id)).toEqual(before);
    expect(entry().history.undoCount).toBe(1);
  });

  it('commits only the latest overlapping rerender for a layer', async () => {
    const { store, entry } = setup();
    const id = (await createTextLayer(source, {}, store))!;
    const earlier = pendingRaster();
    const latest = pendingRaster();
    vi.mocked(rasterizeText)
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(latest.promise);
    const firstEdit = updateTextLayer(id, updated, store);
    const latestSource = { ...updated, text: 'Latest' };
    const lastEdit = updateTextLayer(id, latestSource, store);
    earlier.resolve(result(3, 4, 99));
    expect(await firstEdit).toBe(false);
    const raster = result(4, 5, 200);
    latest.resolve(raster);
    expect(await lastEdit).toBe(true);
    expect(bitmap(store, id).layer.text).toEqual(latestSource);
    expect(bitmap(store, id).pixels).toEqual(raster.pixels);
    expect(entry().history.undoCount).toBe(2);
  });
});
