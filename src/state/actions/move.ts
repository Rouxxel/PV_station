// Move tool actions (PRD §2.4): move the active layer, or lift the selected pixels of the active
// pixel layer and move them, as one undoable step per gesture.
//
// - Session: `beginMove` decides the mode from the document. Without a selection it moves the
//   active pixel layer (`offsetX/offsetY`); with one it lifts the selected pixels. `moveTo(dx, dy)`
//   previews a total offset (rounded to whole document pixels) without recording history;
//   `endMove` commits it as ONE step (`Move` or `Move Selection`), `cancelMove` drops it.
// - Preview: the session patches the store directly (layer offset, or a replaced layer buffer plus
//   the shifted selection) without touching the dirty flag; the commit then records the step from
//   the state before the gesture, so undo restores pixel-identical content.
// - Lifted pixels: the source keeps `alpha · (1 − s)` (s = selection coverage), the floating
//   pixels carry `alpha · s` and are composited back (source-over) at the offset. Pixels moved off
//   the layer's buffer are clipped. The selection mask moves with them (clipped to the document).
// - Refusals: locked layers refuse with the `LAYER LOCKED` notice; hidden, non-pixel or missing
//   layers (and a selection that covers none of the layer) refuse silently.
// - `nudge(dx, dy)` is a whole gesture in one call: arrow keys move by 1 px, Shift+arrow by 10.

import { findLayer, updateLayer } from '../../core/document/ops';
import type { Document, LayerId, PixelLayer, Rect, Selection } from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { isEmpty, selectionFromAlpha } from '../../core/selection/selection';
import { getAppStore, type AppStore } from '../store';
import { commit, commitPixelCommand } from './history';
import { refuse } from './layers';
import { selectionClip } from './paint';
import { activeSelection } from './selection';

type Pixels = Uint8ClampedArray | Uint8Array;

interface LayerMove {
  kind: 'layer';
  store: AppStore;
  documentId: string;
  layerId: LayerId;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
}

interface PixelMove {
  kind: 'pixels';
  store: AppStore;
  documentId: string;
  layerId: LayerId;
  bufferId: string;
  width: number;
  height: number;
  /** The layer buffer before the gesture (its undo state). */
  before: Pixels;
  /** The layer with the selected pixels lifted out. */
  holed: Uint8ClampedArray;
  /** The lifted pixels (straight RGBA, alpha scaled by coverage), layer-sized. */
  floating: Uint8ClampedArray;
  /** Layer-space bounds of the lifted pixels. */
  source: Rect;
  selection: Selection;
  /** The buffer array the store holds while the preview is shown. */
  shown: Pixels;
  dx: number;
  dy: number;
}

type MoveSession = LayerMove | PixelMove;

let session: MoveSession | null = null;

/** True while a move gesture is open. */
export function isMoving(): boolean {
  return session !== null;
}

/** What a move on `doc` would do right now, or null when it may not move anything. */
export function moveMode(doc: Document): 'layer' | 'pixels' | null {
  const layer = movableLayer(doc);
  if (!layer) return null;
  return activeSelection(doc) ? 'pixels' : 'layer';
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

/**
 * Opens a move gesture on the active document. Returns false (changing nothing) when there is no
 * document or the active layer cannot be moved; a locked layer also shows `LAYER LOCKED`. An open
 * gesture is cancelled first.
 */
export function beginMove(store: AppStore = getAppStore()): boolean {
  cancelMove();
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
    session = {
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
  const before = store.getState().bufferStore.get(target.buffer);
  if (!before || before.length !== target.width * target.height * 4) return false;
  const lifted = lift(before, target, selection);
  if (!lifted) return false;
  session = {
    kind: 'pixels',
    store,
    documentId: id,
    layerId: target.id,
    bufferId: target.buffer,
    width: target.width,
    height: target.height,
    before,
    ...lifted,
    selection,
    shown: before,
    dx: 0,
    dy: 0,
  };
  return true;
}

/** Splits `buffer` into the layer without the selected pixels and the lifted pixels. */
function lift(
  buffer: Pixels,
  layer: PixelLayer,
  selection: Selection,
): { holed: Uint8ClampedArray; floating: Uint8ClampedArray; source: Rect } | null {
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
function placeFloating(move: PixelMove, dx: number, dy: number): Uint8ClampedArray {
  const { width, height, holed, floating, source } = move;
  const out = holed.slice();
  const xs = Math.max(source.x, -dx);
  const xe = Math.min(source.x + source.width, width - dx);
  const ys = Math.max(source.y, -dy);
  const ye = Math.min(source.y + source.height, height - dy);
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const f = (y * width + x) * 4;
      const fa = floating[f + 3]!;
      if (fa === 0) continue;
      const d = ((y + dy) * width + x + dx) * 4;
      const da = out[d + 3]!;
      if (fa === 255 || da === 0) {
        out[d] = floating[f]!;
        out[d + 1] = floating[f + 1]!;
        out[d + 2] = floating[f + 2]!;
        out[d + 3] = fa;
        continue;
      }
      // Straight-alpha source-over.
      const as = fa / 255;
      const keep = (da / 255) * (1 - as);
      const ao = as + keep;
      for (let c = 0; c < 3; c++) {
        out[d + c] = Math.round((floating[f + c]! * as + out[d + c]! * keep) / ao);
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

/** The open session if it still belongs to the active document and its layer/buffer. */
function liveSession(): MoveSession | null {
  const move = session;
  if (!move) return null;
  const state = move.store.getState();
  const doc = state.documents[move.documentId]?.doc;
  const layer = doc ? findLayer(doc.layers, move.layerId) : undefined;
  const valid =
    state.activeDocumentId === move.documentId &&
    layer?.kind === 'pixel' &&
    (move.kind === 'layer' || state.bufferStore.get(move.bufferId) === move.shown);
  if (!valid) {
    session = null;
    return null;
  }
  return move;
}

/**
 * Previews the open gesture at a total offset of (dx, dy) document px from where it began
 * (rounded to whole pixels). Records no history.
 */
export function moveTo(dx: number, dy: number): void {
  const move = liveSession();
  if (!move) return;
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  if (rx === move.dx && ry === move.dy) return;
  move.dx = rx;
  move.dy = ry;
  if (move.kind === 'layer') {
    patchDoc(move.store, move.documentId, (doc) =>
      updateLayer(doc, move.layerId, { offsetX: move.originX + rx, offsetY: move.originY + ry }),
    );
    return;
  }
  const { width, height } = move;
  // Offsets past the buffer move everything off it; clamp so the maths stays bounded.
  const pixels = placeFloating(move, clamp(rx, -width, width), clamp(ry, -height, height));
  move.shown = pixels;
  setBuffer(move.store, move.bufferId, pixels);
  const moved = movedSelection(move.selection, rx, ry);
  patchDoc(move.store, move.documentId, (doc) => ({ ...doc, selection: moved }));
}

/** Restores what the preview changed (no history). */
function restore(move: MoveSession): void {
  if (move.kind === 'layer') {
    if (move.dx === 0 && move.dy === 0) return;
    patchDoc(move.store, move.documentId, (doc) =>
      findLayer(doc.layers, move.layerId)
        ? updateLayer(doc, move.layerId, { offsetX: move.originX, offsetY: move.originY })
        : doc,
    );
    return;
  }
  if (move.shown === move.before) return;
  if (move.store.getState().bufferStore.get(move.bufferId) === move.shown) {
    setBuffer(move.store, move.bufferId, move.before);
  }
  move.shown = move.before;
  patchDoc(move.store, move.documentId, (doc) => ({ ...doc, selection: move.selection }));
}

/** Drops the open gesture and puts back what its preview changed. */
export function cancelMove(): void {
  const move = liveSession();
  session = null;
  if (move) restore(move);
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
 * Commits the open gesture as one history step: `Move` (layer offset) or `Move Selection`
 * (pixels and selection). Resolves to true when a step was recorded; false without a gesture, for
 * a zero offset, or when the document changed under the gesture.
 */
export async function endMove(): Promise<boolean> {
  const move = liveSession();
  session = null;
  if (!move) return false;
  const { dx, dy } = move;
  restore(move);
  if (dx === 0 && dy === 0) return false;
  if (move.kind === 'layer') {
    const { layerId, originX, originY } = move;
    const command: Command = {
      label: 'Move',
      bytes: 0,
      apply: (doc) => updateLayer(doc, layerId, { offsetX: originX + dx, offsetY: originY + dy }),
      revert: (doc) => updateLayer(doc, layerId, { offsetX: originX, offsetY: originY }),
    };
    return commit(command, move.store);
  }
  const { width, height, source, selection: original } = move;
  const after = placeFloating(move, clamp(dx, -width, width), clamp(dy, -height, height));
  const moved = movedSelection(original, dx, dy);
  const target = { x: source.x + dx, y: source.y + dy, width: source.width, height: source.height };
  const rect = clipToBuffer(unionRect(source, target), width, height);
  const docChange = {
    apply: (doc: Document) => ({ ...doc, selection: moved }),
    revert: (doc: Document) => ({ ...doc, selection: original }),
  };
  if (!rect) {
    // Nothing visible moved: only the selection travels.
    const command: Command = { label: 'Move Selection', bytes: 0, ...docChange };
    return commit(command, move.store);
  }
  return commitPixelCommand(
    {
      label: 'Move Selection',
      bufferId: move.bufferId,
      rect,
      before: move.before,
      after,
      docChange,
      layout: { width, channels: 4 },
    },
    move.store,
  );
}

/**
 * Moves the active layer (or the selected pixels) by (dx, dy) document px as one history step,
 * as an arrow-key nudge does. Resolves to false when nothing could move.
 */
export async function nudge(
  dx: number,
  dy: number,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  if (session) await endMove();
  if (!beginMove(store)) return false;
  moveTo(dx, dy);
  return endMove();
}
