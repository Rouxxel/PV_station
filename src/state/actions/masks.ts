// Layer masks (PRD §2.3) on the active document's active layer.
//
// - Commands: Reveal All / Hide All / From Selection add a document-sized 8-bit mask (white,
//   black, or the selection's coverage); Delete removes it; Enable/Disable toggles `enabled`;
//   Invert replaces the mask with 255 − value; Apply bakes the mask into a pixel layer's alpha
//   and removes it. Each is ONE undoable command recorded through `commit`, and like the layer
//   ops it keeps the arrays it swaps in and out of `bufferStore` (buffers are replaced, never
//   mutated, so the renderer re-uploads them).
// - Paint target and mask view are UI state (not history, not dirty), kept per document in a
//   small store keyed by document id. Each entry remembers the layer it was set for, so it
//   falls back to the layer (and the normal view) as soon as another layer becomes active or the
//   layer loses its mask (delete, apply, undo of add): no reset bookkeeping is needed.
// - Locked layers refuse every mask edit except Enable/Disable (like painting refuses them).

import { retainsPixelSource } from '../../core/document/imageOps';
import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { createId, findLayer, updateLayer } from '../../core/document/ops';
import type { BufferId, Document, Layer, LayerId, LayerMask } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

/** What Brush/Eraser strokes paint into: the active layer's pixels or its mask. */
export type PaintTarget = 'layer' | 'mask';

type Pixels = Uint8ClampedArray | Uint8Array;

// ------------------------------------------------------------------ paint target / mask view

/** Per-document mask UI state, valid only while `layerId` is the active layer with a mask. */
export interface MaskUiEntry {
  layerId: LayerId;
  target: PaintTarget;
  /** Alt-click on the mask thumbnail: the canvas shows the mask alone, as greyscale. */
  maskView: boolean;
}

interface MaskUiState {
  entries: Record<string, MaskUiEntry>;
}

/** The mask UI store (exported for subscriptions; change it through the actions below). */
export const maskUiStore = createStore<MaskUiState>(() => ({ entries: {} }));

/** The active layer if it has a mask. */
export function activeMaskLayer(doc: Document | undefined | null): Layer | null {
  if (!doc || doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  return layer?.mask ? layer : null;
}

/** The entry in effect for `doc`: null when it belongs to another layer or the mask is gone. */
export function effectiveMaskUi(
  entry: MaskUiEntry | undefined,
  doc: Document | undefined | null,
): MaskUiEntry | null {
  if (!entry) return null;
  const layer = activeMaskLayer(doc);
  return layer && layer.id === entry.layerId ? entry : null;
}

function activeDoc(store: AppStore): [string, Document] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry.doc] : null;
}

/** The paint target of document `docId` (`'layer'` unless the active layer's mask is targeted). */
export function getPaintTarget(docId: string, doc: Document): PaintTarget {
  return effectiveMaskUi(maskUiStore.getState().entries[docId], doc)?.target ?? 'layer';
}

function setEntry(docId: string, entry: MaskUiEntry | null): void {
  const { entries } = maskUiStore.getState();
  const next = { ...entries };
  if (entry) next[docId] = entry;
  else delete next[docId];
  maskUiStore.setState({ entries: next });
}

/**
 * Targets the active layer's pixels or its mask for painting (not a history step). Targeting
 * the mask needs a mask; targeting the layer also leaves the mask view. Returns false when
 * nothing changed.
 */
export function setPaintTarget(target: PaintTarget, store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const current = effectiveMaskUi(maskUiStore.getState().entries[docId], doc);
  if (target === 'layer') {
    if (!current || (current.target === 'layer' && !current.maskView)) return false;
    setEntry(docId, null);
    return true;
  }
  const layer = activeMaskLayer(doc);
  if (!layer) return false;
  if (current?.target === 'mask') return false;
  setEntry(docId, { layerId: layer.id, target: 'mask', maskView: current?.maskView ?? false });
  return true;
}

/** True while the active document's canvas shows the active layer's mask alone. */
export function isMaskViewActive(store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  return effectiveMaskUi(maskUiStore.getState().entries[active[0]], active[1])?.maskView === true;
}

/**
 * Shows or hides the mask-only view of the active layer's mask (not a history step). Showing it
 * also targets the mask. Returns false when nothing changed or the layer has no mask.
 */
export function setMaskView(on: boolean, store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const layer = activeMaskLayer(doc);
  if (!layer) return false;
  const current = effectiveMaskUi(maskUiStore.getState().entries[docId], doc);
  if ((current?.maskView ?? false) === on) return false;
  setEntry(docId, {
    layerId: layer.id,
    target: on ? 'mask' : (current?.target ?? 'layer'),
    maskView: on,
  });
  return true;
}

/** Alt-click on the mask thumbnail. */
export function toggleMaskView(store: AppStore = getAppStore()): boolean {
  return setMaskView(!isMaskViewActive(store), store);
}

/** The mask buffer the active canvas should show alone, or null for the normal composite. */
export function maskViewBuffer(store: AppStore = getAppStore()): BufferId | null {
  const active = activeDoc(store);
  if (!active || !isMaskViewActive(store)) return null;
  return activeMaskLayer(active[1])?.mask?.buffer ?? null;
}

/** Calls `listener` whenever the paint target or mask view of any document changes. */
export function subscribeMaskUi(listener: () => void): () => void {
  return maskUiStore.subscribe(listener);
}

/** React: the raw mask UI entry of document `docId` (combine with `effectiveMaskUi`). */
export function useMaskUiEntry(docId: string | null): MaskUiEntry | undefined {
  return useStore(maskUiStore, (state) => (docId === null ? undefined : state.entries[docId]));
}

/** Forgets every paint target and mask view (tests). */
export function resetMaskUi(): void {
  maskUiStore.setState({ entries: {} });
}

// ------------------------------------------------------------------ guards (menus)

function activeLayer(doc: Document | undefined | null): Layer | null {
  if (!doc || doc.activeLayerId === null) return null;
  return findLayer(doc.layers, doc.activeLayerId) ?? null;
}

/** Reveal All / Hide All: an unlocked active layer without a mask. */
export function canAddMask(doc: Document | undefined | null): boolean {
  const layer = activeLayer(doc);
  return layer !== null && layer.mask === null && !layer.locked;
}

/** From Selection additionally needs a selection of the document's size. */
export function canAddMaskFromSelection(doc: Document | undefined | null): boolean {
  const selection = doc?.selection;
  return (
    canAddMask(doc) &&
    !!selection &&
    selection.width === doc.width &&
    selection.height === doc.height &&
    selection.alpha.length === doc.width * doc.height
  );
}

/** Delete / Invert: an unlocked active layer with a mask. */
export function canEditMask(doc: Document | undefined | null): boolean {
  const layer = activeMaskLayer(doc);
  return layer !== null && !layer.locked;
}

/** Apply: an unlocked active pixel layer with a mask. */
export function canApplyMask(doc: Document | undefined | null): boolean {
  const layer = activeMaskLayer(doc);
  return layer?.kind === 'pixel' && !layer.locked && !retainsPixelSource(layer);
}

// ------------------------------------------------------------------ commands

interface BufferSwap {
  set?: ReadonlyMap<BufferId, Pixels>;
  remove?: readonly BufferId[];
}

function swapBuffers(store: AppStore, swap: BufferSwap): void {
  if (!swap.set?.size && !swap.remove?.length) return;
  const next = new Map(store.getState().bufferStore);
  for (const id of swap.remove ?? []) next.delete(id);
  for (const [id, pixels] of swap.set ?? []) next.set(id, pixels);
  store.setState({ bufferStore: next });
}

/**
 * Records one mask change of `layerId`: the layer's `mask` goes from `before` to `after` and the
 * buffer store gets `forward` (and `backward` on undo). `bytes` counts arrays only the command
 * keeps alive.
 */
function commitMaskChange(
  store: AppStore,
  label: string,
  layerId: LayerId,
  before: LayerMask | null,
  after: LayerMask | null,
  forward: BufferSwap,
  backward: BufferSwap,
  bytes: number,
): boolean {
  const command: Command = {
    label,
    bytes,
    apply(doc) {
      swapBuffers(store, forward);
      return updateLayer(doc, layerId, { mask: after });
    },
    revert(doc) {
      swapBuffers(store, backward);
      return updateLayer(doc, layerId, { mask: before });
    },
  };
  return commit(command, store);
}

export type AddMaskMode = 'reveal' | 'hide' | 'selection';

/**
 * Layer > Layer Mask > Reveal All / Hide All / From Selection: adds an enabled mask (white,
 * black or the selection's coverage) to the active layer and targets it for painting. Returns
 * false (changing nothing) when the layer is locked, already has a mask, or (From Selection)
 * there is no selection.
 */
export function addMask(mode: AddMaskMode, store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  if (mode === 'selection' ? !canAddMaskFromSelection(doc) : !canAddMask(doc)) return false;
  const layer = activeLayer(doc)!;
  const size = doc.width * doc.height;
  let pixels: Uint8Array;
  if (mode === 'selection') pixels = doc.selection!.alpha.slice();
  else pixels = new Uint8Array(size).fill(mode === 'reveal' ? 255 : 0);
  const mask: LayerMask = { buffer: createId(), enabled: true };
  const done = commitMaskChange(
    store,
    'Add Layer Mask',
    layer.id,
    null,
    mask,
    { set: new Map([[mask.buffer, pixels]]) },
    { remove: [mask.buffer] },
    0,
  );
  if (done) setEntry(docId, { layerId: layer.id, target: 'mask', maskView: false });
  return done;
}

/** Layer > Layer Mask > Delete: removes the active layer's mask (undo keeps its pixels). */
export function deleteMask(store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active || !canEditMask(active[1])) return false;
  const layer = activeMaskLayer(active[1])!;
  const mask = layer.mask!;
  const pixels = store.getState().bufferStore.get(mask.buffer);
  if (!pixels) return false;
  return commitMaskChange(
    store,
    'Delete Layer Mask',
    layer.id,
    mask,
    null,
    { remove: [mask.buffer] },
    { set: new Map([[mask.buffer, pixels]]) },
    pixels.byteLength,
  );
}

/**
 * Enables or disables the mask of `layerId` (the active layer by default; Shift-click on the
 * mask thumbnail). Allowed on locked layers. Returns false when nothing changed.
 */
export function setMaskEnabled(
  enabled: boolean,
  layerId?: LayerId,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const id = layerId ?? doc.activeLayerId;
  const layer = id === null ? undefined : findLayer(doc.layers, id);
  if (!layer?.mask || layer.mask.enabled === enabled) return false;
  const before = layer.mask;
  return commitMaskChange(
    store,
    enabled ? 'Enable Layer Mask' : 'Disable Layer Mask',
    layer.id,
    before,
    { ...before, enabled },
    {},
    {},
    0,
  );
}

/** Flips the enabled state of `layerId`'s mask (the active layer by default). */
export function toggleMaskEnabled(layerId?: LayerId, store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const id = layerId ?? active[1].activeLayerId;
  const layer = id === null ? undefined : findLayer(active[1].layers, id);
  if (!layer?.mask) return false;
  return setMaskEnabled(!layer.mask.enabled, layer.id, store);
}

/** 255 − v for every mask value. */
export function invertedMask(pixels: Pixels): Uint8Array {
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) out[i] = 255 - pixels[i]!;
  return out;
}

/** Layer > Layer Mask > Invert (Ctrl+I while the mask is targeted). */
export function invertMask(store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active || !canEditMask(active[1])) return false;
  const layer = activeMaskLayer(active[1])!;
  const mask = layer.mask!;
  const before = store.getState().bufferStore.get(mask.buffer);
  if (!before) return false;
  const after = invertedMask(before);
  return commitMaskChange(
    store,
    'Invert Layer Mask',
    layer.id,
    mask,
    mask,
    { set: new Map([[mask.buffer, after]]) },
    { set: new Map([[mask.buffer, before]]) },
    before.byteLength,
  );
}

/**
 * Bakes a document-sized mask into a pixel layer's straight RGBA: alpha × mask / 255, rounded
 * half-up, colour cleared where the alpha rounds to 0. Layer pixels outside the document have
 * no mask value and are kept.
 */
export function bakeMask(
  pixels: Pixels,
  layer: { width: number; height: number; offsetX: number; offsetY: number },
  mask: Pixels,
  docWidth: number,
  docHeight: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels);
  for (let y = 0; y < layer.height; y++) {
    const dy = y + layer.offsetY;
    if (dy < 0 || dy >= docHeight) continue;
    for (let x = 0; x < layer.width; x++) {
      const dx = x + layer.offsetX;
      if (dx < 0 || dx >= docWidth) continue;
      const i = (y * layer.width + x) * 4;
      const alpha = Math.round((out[i + 3]! * mask[dy * docWidth + dx]!) / 255);
      out[i + 3] = alpha;
      if (alpha === 0) {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
      }
    }
  }
  return out;
}

/**
 * Layer > Layer Mask > Apply: multiplies the active pixel layer's alpha by its mask and removes
 * the mask (one step; undo restores both).
 */
export function applyMask(store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active || !canApplyMask(active[1])) return false;
  const doc = active[1];
  const layer = activeMaskLayer(doc)!;
  if (layer.kind !== 'pixel') return false;
  const mask = layer.mask!;
  const buffers = store.getState().bufferStore;
  const maskPixels = buffers.get(mask.buffer);
  const before = buffers.get(layer.buffer);
  if (!maskPixels || !before) return false;
  if (before.length !== layer.width * layer.height * 4) return false;
  if (maskPixels.length !== doc.width * doc.height) return false;
  const after = bakeMask(before, layer, maskPixels, doc.width, doc.height);
  return commitMaskChange(
    store,
    'Apply Layer Mask',
    layer.id,
    mask,
    null,
    { set: new Map([[layer.buffer, after]]), remove: [mask.buffer] },
    {
      set: new Map<BufferId, Pixels>([
        [layer.buffer, before],
        [mask.buffer, maskPixels],
      ]),
    },
    before.byteLength + maskPixels.byteLength,
  );
}
