import { describe, expect, it } from 'vitest';
import { defaultExposureParams, defaultHslParams } from '../../core/adjustments/types';
import { createDocument } from '../../core/document/ops';
import type { AdjustmentLayer, Document, PixelLayer } from '../../core/document/types';
import { createAppStore, type AppStore } from '../store';
import {
  addAdjustmentLayer,
  adjustmentPreviewStore,
  previewAdjustmentParams,
  setAdjustmentParams,
} from './adjustments';
import { openLoadedDocument } from './documents';
import { redo, undo } from './history';
import { setLocked } from './layers';

function pixel(id: string): PixelLayer {
  return {
    id,
    kind: 'pixel',
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: `buf-${id}`,
    width: 1,
    height: 1,
    offsetX: 0,
    offsetY: 0,
  };
}

function setup(): AppStore {
  const store = createAppStore({ storage: null });
  const doc: Document = {
    ...createDocument({ name: 'T', width: 1, height: 1 }),
    layers: [pixel('base')],
    activeLayerId: 'base',
    selectedLayerIds: ['base'],
  };
  openLoadedDocument(
    {
      doc,
      buffers: new Map([['buf-base', new Uint8ClampedArray(4)]]),
      name: 'T',
      filePath: 'C:/t.pvs',
    },
    store,
  );
  return store;
}

function current(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

function activeAdjustment(store: AppStore): AdjustmentLayer {
  const layer = current(store).doc.layers.at(-1);
  if (!layer || layer.kind !== 'adjustment') throw new Error('expected an active adjustment');
  return layer;
}

function markClean(store: AppStore): void {
  const state = store.getState();
  const id = state.activeDocumentId!;
  const entry = state.documents[id]!;
  store.setState({ documents: { ...state.documents, [id]: { ...entry, dirty: false } } });
}

describe('addAdjustmentLayer', () => {
  it('creates all four types with identity params above the active layer and selects each', () => {
    const store = setup();
    for (const type of ['hsl', 'curves', 'levels', 'exposure'] as const) {
      expect(addAdjustmentLayer(type, store)).toBe(true);
      const layer = activeAdjustment(store);
      expect(layer.adjustment.type).toBe(type);
      expect(current(store).doc.activeLayerId).toBe(layer.id);
      expect(current(store).doc.selectedLayerIds).toEqual([layer.id]);
    }
    expect(current(store).doc.layers.map((layer) => layer.name)).toEqual([
      'base',
      'HSL',
      'Curves',
      'Levels',
      'Exposure',
    ]);
    expect(current(store).history.undoLabels()).toEqual([
      'New Adjustment Layer',
      'New Adjustment Layer',
      'New Adjustment Layer',
      'New Adjustment Layer',
    ]);
  });

  it('undoes and redoes creation without touching pixel buffers', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    expect(current(store).doc.layers).toHaveLength(2);
    undo(store);
    expect(current(store).doc.layers.map((layer) => layer.id)).toEqual(['base']);
    expect(current(store).doc.activeLayerId).toBe('base');
    redo(store);
    expect(current(store).doc.layers).toHaveLength(2);
    expect(store.getState().bufferStore.has('buf-base')).toBe(true);
  });
});

describe('adjustment parameter commands', () => {
  it('previews without history or dirty and commits one step from the gesture start', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    markClean(store);

    const first = defaultHslParams();
    first.master.hue = 40;
    const second = defaultHslParams();
    second.master.hue = 120;
    second.ranges.reds.saturation = -25;

    const committedDoc = current(store).doc;
    expect(previewAdjustmentParams(layer.id, first, store)).toBe(true);
    expect(previewAdjustmentParams(layer.id, second, store)).toBe(true);
    let entry = current(store);
    expect(entry.history.undoLabels()).toEqual(['New Adjustment Layer']);
    expect(entry.dirty).toBe(false);
    // The preview is render-only: neither the committed params nor the document object move.
    expect(entry.doc).toBe(committedDoc);
    expect(activeAdjustment(store).adjustment.params).toEqual(defaultHslParams());
    const live = adjustmentPreviewStore.getState().preview;
    expect(live?.layerId).toBe(layer.id);
    expect(live?.type).toBe('hsl');
    expect(live?.params).toEqual(second);

    expect(setAdjustmentParams(layer.id, second, store)).toBe(true);
    entry = current(store);
    expect(entry.history.undoLabels()).toEqual(['New Adjustment Layer', 'Adjustment']);
    expect(entry.dirty).toBe(true);
    expect(adjustmentPreviewStore.getState().preview).toBeNull();

    undo(store);
    expect(activeAdjustment(store).adjustment.params).toEqual(defaultHslParams());
    redo(store);
    expect(activeAdjustment(store).adjustment.params).toEqual(second);
  });

  it('commits direct edits and ignores a release at the original value', () => {
    const store = setup();
    addAdjustmentLayer('exposure', store);
    const layer = activeAdjustment(store);
    markClean(store);

    const identity = { exposure: 0, offset: 0, gamma: 1 };
    expect(setAdjustmentParams(layer.id, identity, store)).toBe(false);
    expect(current(store).history.undoLabels()).toEqual(['New Adjustment Layer']);
    expect(current(store).dirty).toBe(false);

    const changed = { exposure: 1.5, offset: -0.125, gamma: 2.2 };
    expect(setAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(current(store).history.undoLabels()).toEqual(['New Adjustment Layer', 'Adjustment']);
    expect(activeAdjustment(store).adjustment.params).toEqual(changed);
    undo(store);
    expect(activeAdjustment(store).adjustment.params).toEqual(identity);
  });

  it('restores the original params when the commit value equals the gesture start', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    markClean(store);
    const changed = defaultHslParams();
    changed.master.lightness = 30;
    expect(previewAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(setAdjustmentParams(layer.id, defaultHslParams(), store)).toBe(false);
    expect(activeAdjustment(store).adjustment.params).toEqual(defaultHslParams());
    expect(current(store).history.undoLabels()).toEqual(['New Adjustment Layer']);
    expect(current(store).dirty).toBe(false);
  });

  it('keeps the gesture override at the start value until the unchanged release commits', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    const changed = defaultHslParams();
    changed.master.lightness = 30;
    expect(previewAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(adjustmentPreviewStore.getState().preview).not.toBeNull();

    // Returning to the start mid-gesture must not fall back to a document-space recomposite:
    // the override stays live (now with the original values) until release.
    expect(previewAdjustmentParams(layer.id, defaultHslParams(), store)).toBe(true);
    const returned = adjustmentPreviewStore.getState().preview;
    expect(returned?.layerId).toBe(layer.id);
    expect(returned?.params).toEqual(defaultHslParams());

    // Controls opt into an unchanged-release commit for exactly this cleanup. It records no
    // history because the before/after params are identical, but it drops the render override.
    expect(setAdjustmentParams(layer.id, defaultHslParams(), store)).toBe(false);
    expect(adjustmentPreviewStore.getState().preview).toBeNull();
    expect(current(store).history.undoLabels()).toEqual(['New Adjustment Layer']);
  });

  it('cancels the render-only preview when the document entry changes under the gesture', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    const changed = defaultHslParams();
    changed.master.hue = 90;
    expect(previewAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(adjustmentPreviewStore.getState().preview?.layerId).toBe(layer.id);

    const state = store.getState();
    const docId = state.activeDocumentId!;
    const entry = state.documents[docId]!;
    // Any outside entry replacement (edit, undo/redo, selection metadata or close) invalidates
    // the gesture baseline. The side channel must not keep showing stale render state afterwards.
    store.setState({ documents: { ...state.documents, [docId]: { ...entry } } });
    expect(adjustmentPreviewStore.getState().preview).toBeNull();

    // A later release is therefore a direct edit from the committed params, not a continuation
    // of the cancelled gesture.
    expect(setAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(activeAdjustment(store).adjustment.params).toEqual(changed);
  });

  it('cancels the render-only preview when another document becomes active', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    const changed = defaultHslParams();
    changed.master.hue = 90;
    expect(previewAdjustmentParams(layer.id, changed, store)).toBe(true);
    expect(adjustmentPreviewStore.getState().preview?.layerId).toBe(layer.id);

    store.setState({ activeDocumentId: null });
    expect(adjustmentPreviewStore.getState().preview).toBeNull();
  });

  it.each([
    ['lux', { amount: -1 }],
    ['contrast', { amount: Number.NaN }],
    ['splitTone', { shadowHue: 361, shadowAmount: 0, highlightHue: 45, highlightAmount: 0 }],
    ['splitTone', { amount: 10 }],
  ] as const)('rejects invalid %s params in both preview and commit', (type, params) => {
    const store = setup();
    addAdjustmentLayer(type, store);
    markClean(store);
    const layer = activeAdjustment(store);
    const before = current(store);
    expect(() => previewAdjustmentParams(layer.id, params, store)).toThrow(TypeError);
    expect(() => setAdjustmentParams(layer.id, params, store)).toThrow(TypeError);
    expect(adjustmentPreviewStore.getState().preview).toBeNull();
    expect(current(store)).toBe(before);
    expect(current(store).history.undoLabels()).toEqual(['New Adjustment Layer']);
  });

  it('refuses locked layers and rejects params of the wrong adjustment type', () => {
    const store = setup();
    addAdjustmentLayer('hsl', store);
    const layer = activeAdjustment(store);
    expect(() => previewAdjustmentParams(layer.id, defaultExposureParams(), store)).toThrow(
      TypeError,
    );
    expect(() => setAdjustmentParams(layer.id, defaultExposureParams(), store)).toThrow(TypeError);

    setLocked(layer.id, true, store);
    const before = activeAdjustment(store).adjustment.params;
    const changed = defaultHslParams();
    changed.master.hue = 90;
    expect(previewAdjustmentParams(layer.id, changed, store)).toBe(false);
    expect(setAdjustmentParams(layer.id, changed, store)).toBe(false);
    expect(activeAdjustment(store).adjustment.params).toEqual(before);
  });
});
