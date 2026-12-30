import { describe, expect, it } from 'vitest';
import type { PixelLayer } from '../../core/document/types';
import { createAppStore, type AppStore } from '../store';
import { activateDocument, newDocumentFromPixels } from './documents';
import { canApplyFilter } from './filters';
import { canFill } from './fill';
import { redo, undo } from './history';
import { cropDocument, flipCanvas, resizeCanvas, resizeImage, rotateCanvas } from './imageOps';
import { applyLayerFrame, bakeLayerFrame, DEFAULT_LAYER_FRAME } from './layerFraming';
import { addLayer, selectLayer, setLocked } from './layers';
import { addMask, applyMask } from './masks';
import { beginMove, moveMode, nudge } from './move';
import { resolveTarget } from './paint';
import { selectAll } from './selection';
import { beginTransform, canTransform } from './transform';

const ORIGINAL = new Uint8ClampedArray([
  11, 22, 33, 0, 50, 60, 70, 255, 80, 90, 100, 255, 110, 120, 130, 255, 141, 151, 161, 255, 170,
  180, 190, 255, 196, 200, 210, 255, 220, 230, 240, 255,
]);

function fixture() {
  const store = createAppStore({ storage: null });
  const id = newDocumentFromPixels({ name: 'Photo', width: 4, height: 2, pixels: ORIGINAL }, store);
  const entry = () => store.getState().documents[id]!;
  const layer = () => entry().doc.layers[0] as PixelLayer;
  return { store, id, entry, layer, layerId: layer().id };
}

function pixels(store: AppStore, layer: PixelLayer) {
  return store.getState().bufferStore.get(layer.buffer);
}

describe('layer framing', () => {
  it('renders each crop from the original at the layer-local offset, with exact reset and undo', async () => {
    const { store, entry, layer, layerId } = fixture();
    expect(addLayer(store)).toBe(true);
    const sibling = entry().doc.layers[1]!;
    selectLayer(layerId, store);
    expect(await nudge(7, 8, store)).toBe(true);

    expect(await applyLayerFrame(layerId, { ...DEFAULT_LAYER_FRAME, left: 1 }, store)).toBe(true);
    const first = layer();
    expect(first).toMatchObject({ width: 3, height: 2, offsetX: 8, offsetY: 8 });
    expect(pixels(store, first)).toEqual(
      new Uint8ClampedArray([...ORIGINAL.slice(4, 16), ...ORIGINAL.slice(20, 32)]),
    );
    expect(store.getState().bufferStore.get(first.framing!.source.buffer)).toBe(ORIGINAL);
    expect(entry().history.peekUndo()?.label).toBe('Frame Layer');

    expect(
      await applyLayerFrame(layerId, { ...DEFAULT_LAYER_FRAME, top: 1, right: 2 }, store),
    ).toBe(true);
    const second = layer();
    expect(second).toMatchObject({ width: 2, height: 1, offsetX: 7, offsetY: 9 });
    expect(pixels(store, layer())).toEqual(ORIGINAL.slice(16, 24));
    expect(layer().framing?.source).toBe(first.framing?.source);
    expect(entry().doc).toMatchObject({ width: 4, height: 2 });
    expect(entry().doc.layers[1]).toBe(sibling);

    expect(undo(store)).toBe(true);
    expect(layer()).toBe(first);
    expect(redo(store)).toBe(true);
    expect(layer()).toBe(second);
    expect(await nudge(-1, 2, store)).toBe(true);
    expect(await applyLayerFrame(layerId, DEFAULT_LAYER_FRAME, store)).toBe(true);
    expect(layer()).toMatchObject({ width: 4, height: 2, offsetX: 6, offsetY: 10 });
    expect(pixels(store, layer())).toEqual(ORIGINAL);
    expect(await applyLayerFrame(layerId, DEFAULT_LAYER_FRAME, store)).toBe(false);
  });

  it('pans from the original and rejects invalid, locked and stale edits', async () => {
    const { store, id, entry, layer, layerId } = fixture();
    for (const settings of [{ left: 4 }, { top: 0.5 }, { panX: Infinity }, { zoom: 0 }]) {
      expect(await applyLayerFrame(layerId, { ...DEFAULT_LAYER_FRAME, ...settings }, store)).toBe(
        false,
      );
    }
    expect(entry().history.canUndo).toBe(false);

    const frame = { ...DEFAULT_LAYER_FRAME, panX: 1 };
    const pending = applyLayerFrame(layerId, frame, store);
    const other = newDocumentFromPixels(
      { name: 'Other', width: 4, height: 2, pixels: ORIGINAL },
      store,
    );
    activateDocument(id, store);
    expect(await pending).toBe(false);
    expect(store.getState().documents[other]?.history.canUndo).toBe(false);

    setLocked(layerId, true, store);
    expect(await applyLayerFrame(layerId, frame, store)).toBe(false);
    setLocked(layerId, false, store);
    const superseded = applyLayerFrame(layerId, { ...DEFAULT_LAYER_FRAME, panY: 1 }, store);
    const latest = applyLayerFrame(layerId, frame, store);
    expect(await superseded).toBe(false);
    expect(await latest).toBe(true);
    expect(pixels(store, layer())?.slice(4, 16)).toEqual(
      new Uint8ClampedArray([0, 0, 0, 0, ...ORIGINAL.slice(4, 12)]),
    );
  });

  it('guards raster edits, retains separate mask and placement edits, and bakes reversibly', async () => {
    const { store, entry, layer, layerId } = fixture();
    expect(resolveTarget(entry().doc)).not.toBeNull();
    expect(canFill(store.getState())).toBe(true);
    expect(canApplyFilter(store.getState())).toBe(true);
    expect(canTransform(store.getState())).toBe(true);

    expect(await applyLayerFrame(layerId, { ...DEFAULT_LAYER_FRAME, right: 1 }, store)).toBe(true);
    const source = layer().framing!.source.buffer;
    const framedPixels = pixels(store, layer());
    expect(resolveTarget(entry().doc)).toBeNull();
    expect(canFill(store.getState())).toBe(false);
    expect(canApplyFilter(store.getState())).toBe(false);
    expect(canTransform(store.getState())).toBe(false);
    expect(await beginTransform(store)).toBe(false);
    expect(await rotateCanvas('90cw', store)).toBe(false);
    expect(await flipCanvas('horizontal', store)).toBe(false);
    expect(
      await resizeImage({ width: 2, height: 2, ppi: 72, resample: true, method: 'nearest' }, store),
    ).toBe(false);

    expect(addMask('reveal', store)).toBe(true);
    expect(resolveTarget(entry().doc, 'mask')?.channels).toBe(1);
    expect(applyMask(store)).toBe(false);
    expect(selectAll(store)).toBe(true);
    expect(moveMode(entry().doc)).toBeNull();
    expect(beginMove(store)).toBe(false);

    const crop = { x: 1, y: 0, width: 3, height: 2 };
    expect(await cropDocument(crop, { deleteCropped: true }, store)).toBe(false);
    expect(await cropDocument(crop, { deleteCropped: false }, store)).toBe(true);
    expect(layer().offsetX).toBe(-1);
    expect(
      await resizeCanvas(
        { width: 4, height: 2, anchor: 'top-left', extension: 'transparent' },
        store,
      ),
    ).toBe(true);
    expect(pixels(store, layer())).toBe(framedPixels);

    expect(bakeLayerFrame(layerId, store)).toBe(true);
    expect(layer().framing).toBeUndefined();
    expect(store.getState().bufferStore.has(source)).toBe(false);
    expect(pixels(store, layer())).toBe(framedPixels);
    expect(resolveTarget(entry().doc)).not.toBeNull();
    expect(undo(store)).toBe(true);
    expect(layer().framing?.source.buffer).toBe(source);
    expect(store.getState().bufferStore.get(source)).toBe(ORIGINAL);
    expect(pixels(store, layer())).toBe(framedPixels);
    expect(redo(store)).toBe(true);
    expect(store.getState().bufferStore.has(source)).toBe(false);
  });
});
