// Move tool actions (PRD §2.4, §2.5): move the active layer, or lift the selected pixels of the
// active pixel layer and let them float until they are committed as one undoable step.
//
// - Gestures: `beginMove` decides the mode from the document. Without a selection it moves the
//   active pixel layer (`offsetX/offsetY`): `moveTo(dx, dy)` previews a total offset (rounded to
//   whole document pixels) without history and `endMove` commits it as ONE `Move` step.
// - Float: with a selection the first gesture (drag or nudge) lifts the selected pixels into a
//   float held here. Further gestures only move the float; `endMove` ends the gesture and keeps
//   the float, so pixels it passes over are never destroyed. The float becomes ONE
//   `Move Selection` step (pixels plus the moved selection) on `commitMove` (Enter, tool switch,
//   forwarded shortcuts, clicks outside the canvas: see `tools/move`). `cancelMove` (Escape) drops
//   it and restores the original pixels and selection without history. A float back at its origin
//   simply ends (nothing to record).
// - Preview: gestures patch the store directly (layer offset, or the layer buffer plus the shifted
//   selection) without touching the dirty flag; commits record the step from the state before the
//   float, so undo restores pixel-identical content.
// - Outside changes: while a float is open a store subscription compares the document object, the
//   layer buffer array and the active document with what the float last wrote. Any other change
//   (an active-layer switch, a deselect, a menu command, ...) settles the float on the next
//   microtask: still showing the float's pixels → committed (after the outside step, which cannot
//   be reordered; the selection travels with it only if the outside change kept it); the float's
//   buffer replaced by someone else → that change owns the pixels and the float just ends; its
//   document no longer active → restored (history can only record into the active document).
//   Undo while floating: the tool commits before forwarding the shortcut, so Undo removes the move.
// - Lifted pixels: the source keeps `alpha · (1 − s)` (s = selection coverage), the floating
//   pixels carry `alpha · s` and are composited back (source-over) at the offset. Pixels the float
//   carries past the buffer's edges are kept by the float and only clipped when committed. The
//   selection mask moves with them (clipped to the document while shown).
// - Refusals: locked layers refuse with the `LAYER LOCKED` notice; hidden, non-pixel or missing
//   layers refuse silently.
// - `nudge(dx, dy)` is a whole gesture in one call: arrow keys move by 1 px, Shift+arrow by 10.

import { retainsPixelSource } from '../../core/document/imageOps';
import { findLayer, updateLayer } from '../../core/document/ops';
import type { Document, LayerId, PixelLayer, Rect, Selection } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { isEmpty, selectionFromAlpha } from '../../core/selection/selection';
import { getAppStore, type AppStore } from '../store';
import { commit, commitPixelCommand, type DocChange } from './history';
import { refuse } from './layers';
import { selectionClip } from './paint';
import { activeSelection } from './selection';

type Pixels = Uint8ClampedArray | Uint8Array;

interface LayerGesture {
  kind: 'layer';
  store: AppStore;
  documentId: string;
  layerId: LayerId;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
}

/** A gesture moving the open float; offsets are relative to where the float was at its start. */
interface FloatGesture {
  kind: 'pixels';
  baseX: number;
  baseY: number;
  dx: number;
  dy: number;
}

/** Selected pixels lifted off the active layer, floating until committed or cancelled. */
interface Float {
  store: AppStore;
  documentId: string;
  layerId: LayerId;
  bufferId: string;
  width: number;
  height: number;
  /** The layer buffer before the float (its undo state). */
  before: Pixels;
  /** The layer with the selected pixels lifted out. */
  holed: Uint8ClampedArray;
  /** The lifted pixels (straight RGBA, alpha scaled by coverage), layer-sized. */
  floating: Uint8ClampedArray;
  /** Layer-space bounds of the lifted pixels. */
  source: Rect;
  /** The selection before the float. */
  selection: Selection;
  /** Current float offset in document px. */
  dx: number;
  dy: number;
  /** What the float last wrote to the store: buffer array, selection and document object. */
  shown: Pixels;
  shownSelection: Selection | null;
  doc: Document;
  /** True once an outside change has scheduled the float to settle. */
  settling: boolean;
  unsubscribe: () => void;
}

let gesture: LayerGesture | FloatGesture | null = null;
let float: Float | null = null;
/** True while the float writes its own preview (its subscription ignores those changes). */
let writing = false;

/** True while a move gesture or a float is open. */
export function isMoving(): boolean {
  return gesture !== null || float !== null;
}

/** True while lifted pixels float uncommitted. */
export function isFloating(): boolean {
  return float !== null;
}

/** What a move on `doc` would do right now, or null when it may not move anything. */
export function moveMode(doc: Document): 'layer' | 'pixels' | null {
  const layer = movableLayer(doc);
  if (!layer) return null;
  if (!activeSelection(doc)) return 'layer';
  return retainsPixelSource(layer) ? null : 'pixels';
}

function movableLayer(doc: Document): PixelLayer | null {
  if (doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  if (!layer || layer.kind !== 'pixel' || layer.locked || !layer.visible) return null;
  return layer;
}

function activeEntry(store: AppStore) {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? { id: activeDocumentId, entry } : null;
}

/** Replaces document `id`'s model without history and without changing its dirty flag. */
function patchDoc(store: AppStore, id: string, update: (doc: Document) => Document): void {
  const { documents } = store.getState();
  const entry = documents[id];
  if (!entry) return;
  store.setState({ documents: { ...documents, [id]: { ...entry, doc: update(entry.doc) } } });
}

function setBuffer(store: AppStore, bufferId: string, pixels: Pixels): void {
  const { bufferStore } = store.getState();
  store.setState({ bufferStore: new Map(bufferStore).set(bufferId, pixels) });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** True while the store still shows exactly what the float last wrote, in the active document. */
function floatIntact(f: Float): boolean {
  const state = f.store.getState();
  return (
    state.activeDocumentId === f.documentId &&
    state.documents[f.documentId]?.doc === f.doc &&
    state.bufferStore.get(f.bufferId) === f.shown
  );
}

/** Ends the open float (and a float gesture) without touching the store; returns it. */
function detachFloat(): Float | null {
  const f = float;
  float = null;
  if (gesture?.kind === 'pixels') gesture = null;
  if (f) f.unsubscribe();
  return f;
}

/** Puts back the pixels and selection the float replaced, where it still shows them. */
function restoreFloat(f: Float): void {
  const state = f.store.getState();
  if (state.bufferStore.get(f.bufferId) === f.shown && f.shown !== f.before) {
    setBuffer(f.store, f.bufferId, f.before);
  }
  const doc = state.documents[f.documentId]?.doc;
  if (doc && doc.selection === f.shownSelection && f.shownSelection !== f.selection) {
    patchDoc(f.store, f.documentId, (d) => ({ ...d, selection: f.selection }));
  }
}

/**
 * Records a detached float: one `Move Selection` step when the store still shows its pixels in
 * the active document, otherwise it restores (background document) or leaves the store alone
 * (its buffer was replaced by another change). Resolves to true when a step was recorded.
 */
async function settleFloat(f: Float): Promise<boolean> {
  const state = f.store.getState();
  const entry = state.documents[f.documentId];
  if (!entry || state.bufferStore.get(f.bufferId) !== f.shown) return false;
  const layer = findLayer(entry.doc.layers, f.layerId);
  const retainsSource = layer?.kind === 'pixel' && retainsPixelSource(layer);
  if (retainsSource || state.activeDocumentId !== f.documentId || (f.dx === 0 && f.dy === 0)) {
    restoreFloat(f);
    return false;
  }
  const { width, height, source, selection: original, shownSelection: moved, dx, dy } = f;
  // The selection travels with the step only if nothing else replaced it meanwhile.
  const docChange: DocChange | undefined =
    entry.doc.selection === moved
      ? {
          apply: (doc: Document) => ({ ...doc, selection: moved }),
          revert: (doc: Document) => ({ ...doc, selection: original }),
        }
      : undefined;
  const target = { x: source.x + dx, y: source.y + dy, width: source.width, height: source.height };
  const rect = clipToBuffer(unionRect(source, target), width, height);
  if (!rect) {
    // Nothing visible moved: only the selection travels.
    if (!docChange) return false;
    const command: Command = { label: 'Move Selection', bytes: 0, ...docChange };
    return commit(command, f.store);
  }
  return commitPixelCommand(
    {
      label: 'Move Selection',
      bufferId: f.bufferId,
      rect,
      before: f.before,
      after: f.shown,
      ...(docChange ? { docChange } : {}),
      layout: { width, channels: 4 },
    },
    f.store,
  );
}

/** Store subscription of an open float: settles it after any change it did not make itself. */
function watchFloat(f: Float): () => void {
  return f.store.subscribe(() => {
    if (writing || float !== f || f.settling || floatIntact(f)) return;
    f.settling = true;
    // Settle after the outside change has fully landed (other subscribers see a consistent store).
    queueMicrotask(() => {
      if (float !== f) return;
      detachFloat();
      void settleFloat(f).catch(() => {});
    });
  });
}

/** Shows the float at (x, y) document px: buffer and selection, without history. */
function showFloat(f: Float, x: number, y: number): void {
  if (x === f.dx && y === f.dy) return;
  f.dx = x;
  f.dy = y;
  const { width, height } = f;
  // At its origin the float shows the untouched layer (partial coverage recombines exactly).
  const atOrigin = x === 0 && y === 0;
  // Offsets past the buffer move everything off it; clamp so the maths stays bounded.
  const pixels = atOrigin
    ? f.before
    : placeFloating(f, clamp(x, -width, width), clamp(y, -height, height));
  const selection = atOrigin ? f.selection : movedSelection(f.selection, x, y);
  const state = f.store.getState();
  const entry = state.documents[f.documentId];
  if (!entry) return;
  const doc = { ...entry.doc, selection };
  writing = true;
  try {
    f.store.setState({
      bufferStore: new Map(state.bufferStore).set(f.bufferId, pixels),
      documents: { ...state.documents, [f.documentId]: { ...entry, doc } },
    });
  } finally {
    writing = false;
  }
  f.shown = pixels;
  f.shownSelection = selection;
  f.doc = doc;
}

/** Undoes the open gesture's preview (the float stays where the gesture found it). */
function revertGesture(): void {
  const g = gesture;
  gesture = null;
  if (!g) return;
  if (g.kind === 'pixels') {
    if (float && floatIntact(float)) showFloat(float, g.baseX, g.baseY);
    return;
  }
  if (g.dx === 0 && g.dy === 0) return;
  patchDoc(g.store, g.documentId, (doc) =>
    findLayer(doc.layers, g.layerId)
      ? updateLayer(doc, g.layerId, { offsetX: g.originX, offsetY: g.originY })
      : doc,
  );
}

/**
 * Opens a move gesture on the active document. With an open float (of the same store) the
 * gesture moves the float. Returns false (changing nothing) when there is no document or the
 * active layer cannot be moved; a locked layer also shows `LAYER LOCKED`. An open gesture is
 * reverted first.
 */
export function beginMove(store: AppStore = getAppStore()): boolean {
  revertGesture();
  if (float) {
    if (float.store === store && floatIntact(float)) {
      gesture = { kind: 'pixels', baseX: float.dx, baseY: float.dy, dx: 0, dy: 0 };
      return true;
    }
    const stale = detachFloat();
    if (stale) void settleFloat(stale).catch(() => {});
  }
  const active = activeEntry(store);
  if (!active) return false;
  const { id, entry } = active;
  const { doc } = entry;
  if (doc.activeLayerId === null) return false;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  if (layer?.locked) return refuse('LAYER LOCKED');
  const target = movableLayer(doc);
  if (!target) return false;
  const selection = activeSelection(doc);
  if (!selection) {
    gesture = {
      kind: 'layer',
      store,
      documentId: id,
      layerId: target.id,
      originX: target.offsetX,
      originY: target.offsetY,
      dx: 0,
      dy: 0,
    };
    return true;
  }
  if (retainsPixelSource(target)) return false;
  const before = store.getState().bufferStore.get(target.buffer);
  if (!before || before.length !== target.width * target.height * 4) return false;
  const f: Float = {
    store,
    documentId: id,
    layerId: target.id,
    bufferId: target.buffer,
    width: target.width,
    height: target.height,
    before,
    ...lift(before, target, selection),
    selection,
    dx: 0,
    dy: 0,
    shown: before,
    shownSelection: doc.selection,
    doc,
    settling: false,
    unsubscribe: () => {},
  };
  f.unsubscribe = watchFloat(f);
  float = f;
  gesture = { kind: 'pixels', baseX: 0, baseY: 0, dx: 0, dy: 0 };
  return true;
}

/** Splits `buffer` into the layer without the selected pixels and the lifted pixels. */
function lift(
  buffer: Pixels,
  layer: PixelLayer,
  selection: Selection,
): { holed: Uint8ClampedArray; floating: Uint8ClampedArray; source: Rect } {
  const { width, height } = layer;
  const clip = selectionClip(selection, layer);
  const holed = new Uint8ClampedArray(buffer);
  const floating = new Uint8ClampedArray(width * height * 4);
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const s = clip[i]!;
      if (s === 0) continue;
      const o = i * 4;
      const a = buffer[o + 3]!;
      if (a === 0) continue;
      const lifted = Math.round((a * s) / 255);
      const kept = a - lifted;
      holed[o + 3] = kept;
      if (kept === 0) holed.fill(0, o, o + 3);
      if (lifted === 0) continue;
      floating[o] = buffer[o]!;
      floating[o + 1] = buffer[o + 1]!;
      floating[o + 2] = buffer[o + 2]!;
      floating[o + 3] = lifted;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) {
    // Nothing visible is selected: the selection mask still moves, the pixels stay put.
    return { holed, floating, source: { x: 0, y: 0, width: 0, height: 0 } };
  }
  return { holed, floating, source: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } };
}

/** The holed layer with the floating pixels composited back at (dx, dy). */
function placeFloating(f: Float, dx: number, dy: number): Uint8ClampedArray {
  const { width, height, holed, floating, source } = f;
  const out = holed.slice();
  const xs = Math.max(source.x, -dx);
  const xe = Math.min(source.x + source.width, width - dx);
  const ys = Math.max(source.y, -dy);
  const ye = Math.min(source.y + source.height, height - dy);
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * width + x) * 4;
      const fa = floating[i + 3]!;
      if (fa === 0) continue;
      const d = ((y + dy) * width + x + dx) * 4;
      const da = out[d + 3]!;
      if (fa === 255 || da === 0) {
        out[d] = floating[i]!;
        out[d + 1] = floating[i + 1]!;
        out[d + 2] = floating[i + 2]!;
        out[d + 3] = fa;
        continue;
      }
      // Straight-alpha source-over.
      const as = fa / 255;
      const keep = (da / 255) * (1 - as);
      const ao = as + keep;
      for (let c = 0; c < 3; c++) {
        out[d + c] = Math.round((floating[i + c]! * as + out[d + c]! * keep) / ao);
      }
      out[d + 3] = Math.round(ao * 255);
    }
  }
  return out;
}

/** `selection` shifted by (dx, dy) document px; coverage moved off the document is dropped. */
export function shiftSelection(selection: Selection, dx: number, dy: number): Selection {
  if (dx === 0 && dy === 0) return selection;
  const { width, height, alpha } = selection;
  const out = new Uint8Array(width * height);
  const xs = Math.max(0, -dx);
  const xe = Math.min(width, width - dx);
  if (xe > xs) {
    for (let y = Math.max(0, -dy); y < Math.min(height, height - dy); y++) {
      const from = y * width;
      out.set(alpha.subarray(from + xs, from + xe), (y + dy) * width + xs + dx);
    }
  }
  return selectionFromAlpha(width, height, out);
}

/** The selection after a move; an empty result (all moved off the document) is null. */
function movedSelection(selection: Selection, dx: number, dy: number): Selection | null {
  const moved = shiftSelection(selection, dx, dy);
  return isEmpty(moved) ? null : moved;
}

/** The open layer gesture if its document is still active and its layer still a pixel layer. */
function liveLayerGesture(g: LayerGesture): boolean {
  const state = g.store.getState();
  const doc = state.documents[g.documentId]?.doc;
  const layer = doc ? findLayer(doc.layers, g.layerId) : undefined;
  return state.activeDocumentId === g.documentId && layer?.kind === 'pixel';
}

/**
 * Previews the open gesture at a total offset of (dx, dy) document px from where it began
 * (rounded to whole pixels). Records no history.
 */
export function moveTo(dx: number, dy: number): void {
  const g = gesture;
  if (!g) return;
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  if (g.kind === 'pixels') {
    if (!float || !floatIntact(float)) {
      gesture = null;
      return;
    }
    g.dx = rx;
    g.dy = ry;
    showFloat(float, g.baseX + rx, g.baseY + ry);
    return;
  }
  if (!liveLayerGesture(g)) {
    gesture = null;
    return;
  }
  if (rx === g.dx && ry === g.dy) return;
  g.dx = rx;
  g.dy = ry;
  patchDoc(g.store, g.documentId, (doc) =>
    updateLayer(doc, g.layerId, { offsetX: g.originX + rx, offsetY: g.originY + ry }),
  );
}

/** Drops the open gesture and float and puts back what their previews changed (no history). */
export function cancelMove(): void {
  if (gesture?.kind === 'layer') revertGesture();
  gesture = null;
  const f = detachFloat();
  if (f) restoreFloat(f);
}

function unionRect(a: Rect, b: Rect): Rect {
  if (a.width === 0 || a.height === 0) return b;
  if (b.width === 0 || b.height === 0) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

function clipToBuffer(rect: Rect, width: number, height: number): Rect | null {
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

/**
 * Ends the open gesture. A layer move is committed as one `Move` step (true when recorded). A
 * float gesture keeps the float open (true when the gesture moved it); a float back at its origin
 * ends without a step.
 */
export async function endMove(): Promise<boolean> {
  const g = gesture;
  gesture = null;
  if (!g) return false;
  if (g.kind === 'pixels') {
    const f = float;
    if (!f || !floatIntact(f)) return false;
    if (f.dx === 0 && f.dy === 0) detachFloat();
    return g.dx !== 0 || g.dy !== 0;
  }
  if (!liveLayerGesture(g)) return false;
  const { dx, dy } = g;
  gesture = g;
  revertGesture();
  if (dx === 0 && dy === 0) return false;
  const { layerId, originX, originY } = g;
  const command: Command = {
    label: 'Move',
    bytes: 0,
    apply: (doc) => updateLayer(doc, layerId, { offsetX: originX + dx, offsetY: originY + dy }),
    revert: (doc) => updateLayer(doc, layerId, { offsetX: originX, offsetY: originY }),
  };
  return commit(command, g.store);
}

/**
 * Commits the open float (ending any gesture) as ONE `Move Selection` step: the pixels and the
 * moved selection. An open layer gesture is committed as by `endMove`. Resolves to true when a
 * step was recorded; false without a float or for a float back at its origin. The store changes
 * synchronously, so a shortcut forwarded right after acts on the committed state.
 */
export function commitMove(): Promise<boolean> {
  if (gesture?.kind === 'layer') return endMove();
  const f = detachFloat();
  if (!f) return Promise.resolve(false);
  return settleFloat(f);
}

/**
 * Moves the active layer (or the float of the selected pixels) by (dx, dy) document px, as an
 * arrow-key nudge does: one history step for a layer, the float otherwise. Resolves to false
 * when nothing could move.
 */
export async function nudge(
  dx: number,
  dy: number,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  if (gesture) await endMove();
  if (!beginMove(store)) return false;
  moveTo(dx, dy);
  return endMove();
}
