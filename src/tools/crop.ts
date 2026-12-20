// Crop tool (C), Photoshop style: on activation the crop rectangle frames the whole canvas with
// eight handles. Then:
// - drag a handle to move that corner or edge; drag inside an adjusted rectangle to move it;
//   drag anywhere else (or anywhere while the rectangle is still the whole canvas) to draw a new
//   one. Everything snaps to whole document pixels and stays on the canvas; a click without a
//   drag goes back to the whole canvas.
// - the W × H fields show the rectangle's size and resize it when edited (top-left corner kept,
//   moved left/up only when the new size would leave the canvas).
// - "Delete Cropped Pixels" (default on) cuts pixel layers to the new canvas; off keeps the
//   pixels outside it (see `core/document/imageOps.ts`).
// - Enter commits ONE undoable `Crop` step (`state/actions/imageOps.ts`) and refits the view on
//   the new canvas (on the untouched whole-canvas rectangle it does nothing); Esc (or switching
//   tools) drops the rectangle. Nothing is committed in Quick Mask.
// The overlay (veil, dashed outline, thirds while dragging, handles) is `render/passes/crop.pass`.

import type { Document, Rect } from '../core/document/types';
import { docToScreen } from '../core/geometry/viewport';
import { cropHandlePoints, setCropPreview } from '../render/passes/crop.pass';
import { fitViewport } from '../app/canvas/viewportState';
import { cropDocument } from '../state/actions/imageOps';
import type { AppStore } from '../state/store';
import type { Tool, ToolContext, ToolPointer } from './types';

export const CROP_TOOL_ID = 'crop';
/** A handle is hit within this many CSS px of its centre. */
export const HANDLE_HIT_PX = 8;

interface CropState {
  docId: string;
  docWidth: number;
  docHeight: number;
  rect: Rect;
  /** Still the untouched whole-canvas rectangle. */
  pristine: boolean;
}

interface Point {
  x: number;
  y: number;
}

type DragKind = { kind: 'new' } | { kind: 'move' } | { kind: 'handle'; index: number };

type Drag = DragKind & { pointerId: number; start: Point; startRect: Rect };

let state: CropState | null = null;
let drag: Drag | null = null;
let unsubscribe: (() => void) | null = null;

function wholeCanvas(doc: Document): CropState {
  return {
    docId: doc.id,
    docWidth: doc.width,
    docHeight: doc.height,
    rect: { x: 0, y: 0, width: doc.width, height: doc.height },
    pristine: true,
  };
}

function matches(doc: Document): boolean {
  return (
    state !== null &&
    state.docId === doc.id &&
    state.docWidth === doc.width &&
    state.docHeight === doc.height
  );
}

function ensureState(doc: Document): CropState {
  if (!matches(doc)) {
    state = wholeCanvas(doc);
    drag = null;
  }
  return state!;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function activeDocument(store: AppStore): Document | null {
  const { activeDocumentId, documents } = store.getState();
  return activeDocumentId === null ? null : (documents[activeDocumentId]?.doc ?? null);
}

function storedOptions(store: AppStore): Record<string, unknown> {
  const stored = store.getState().toolOptions[CROP_TOOL_ID];
  return typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
}

/** Shows the rectangle and mirrors its size into the W × H fields. */
function show(store: AppStore): void {
  if (!state) {
    setCropPreview({ docId: null, rect: null, thirds: false });
    return;
  }
  setCropPreview({ docId: state.docId, rect: { ...state.rect }, thirds: drag !== null });
  const stored = storedOptions(store);
  const { width, height } = state.rect;
  if (stored.width !== width || stored.height !== height) {
    const { toolOptions } = store.getState();
    store.setState({
      toolOptions: { ...toolOptions, [CROP_TOOL_ID]: { ...stored, width, height } },
    });
  }
}

/** Keeps the tool in step with the store: document switches and edited W × H fields. */
function sync(store: AppStore): void {
  const doc = activeDocument(store);
  if (!doc) {
    if (state !== null) {
      state = null;
      drag = null;
      show(store);
    }
    return;
  }
  if (!matches(doc)) {
    ensureState(doc);
    show(store);
    return;
  }
  if (drag || !state) return;
  const stored = storedOptions(store);
  const w = typeof stored.width === 'number' ? Math.round(stored.width) : state.rect.width;
  const h = typeof stored.height === 'number' ? Math.round(stored.height) : state.rect.height;
  if (w === state.rect.width && h === state.rect.height) return;
  const width = clamp(w, 1, doc.width);
  const height = clamp(h, 1, doc.height);
  state.rect = {
    x: Math.min(state.rect.x, doc.width - width),
    y: Math.min(state.rect.y, doc.height - height),
    width,
    height,
  };
  state.pristine = false;
  show(store);
}

function snap(p: ToolPointer, doc: Document): Point {
  return {
    x: clamp(Math.round(p.docX), 0, doc.width),
    y: clamp(Math.round(p.docY), 0, doc.height),
  };
}

function rectFrom(x0: number, y0: number, x1: number, y1: number): Rect {
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    width: Math.abs(x1 - x0),
    height: Math.abs(y1 - y0),
  };
}

/** Index of the handle under the pointer (screen px), or -1. */
function hitHandle(p: ToolPointer, ctx: ToolContext, rect: Rect): number {
  let best = -1;
  let bestDistance = Infinity;
  cropHandlePoints(rect).forEach((point, index) => {
    const screen = docToScreen(ctx.viewport, point);
    const d = Math.max(Math.abs(screen.x - p.screenX), Math.abs(screen.y - p.screenY));
    if (d <= HANDLE_HIT_PX && d < bestDistance) {
      best = index;
      bestDistance = d;
    }
  });
  return best;
}

function inside(point: Point, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x <= rect.x + rect.width &&
    point.y <= rect.y + rect.height
  );
}

// Edges each handle moves (clockwise from top-left): [left, top, right, bottom].
const HANDLE_EDGES: readonly (readonly [boolean, boolean, boolean, boolean])[] = [
  [true, true, false, false],
  [false, true, false, false],
  [false, true, true, false],
  [false, false, true, false],
  [false, false, true, true],
  [false, false, false, true],
  [true, false, false, true],
  [true, false, false, false],
];

function dragRect(d: Drag, current: Point, doc: Document): Rect {
  const r = d.startRect;
  if (d.kind === 'new') return rectFrom(d.start.x, d.start.y, current.x, current.y);
  if (d.kind === 'move') {
    return {
      ...r,
      x: clamp(r.x + current.x - d.start.x, 0, doc.width - r.width),
      y: clamp(r.y + current.y - d.start.y, 0, doc.height - r.height),
    };
  }
  const [left, top, right, bottom] = HANDLE_EDGES[d.index]!;
  const dx = current.x - d.start.x;
  const dy = current.y - d.start.y;
  const x0 = clamp(r.x + (left ? dx : 0), 0, doc.width);
  const y0 = clamp(r.y + (top ? dy : 0), 0, doc.height);
  const x1 = clamp(r.x + r.width + (right ? dx : 0), 0, doc.width);
  const y1 = clamp(r.y + r.height + (bottom ? dy : 0), 0, doc.height);
  return rectFrom(x0, y0, x1, y1);
}

function reset(store: AppStore): boolean {
  const doc = activeDocument(store);
  const changed = drag !== null || (state !== null && !state.pristine);
  drag = null;
  state = doc ? wholeCanvas(doc) : null;
  show(store);
  return changed;
}

function commitCrop(ctx: ToolContext): void {
  const s = ensureState(ctx.doc);
  // The untouched whole-canvas rectangle commits nothing.
  if (s.pristine) return;
  const store = ctx.actions.store;
  const done = cropDocument(s.rect, { deleteCropped: ctx.options.deleteCropped !== false }, store);
  const doc = activeDocument(store);
  if (done && doc) ctx.view.setViewport(fitViewport(ctx.view.viewport, doc));
  reset(store);
}

export const tool: Tool = {
  id: CROP_TOOL_ID,
  label: 'Crop',
  shortcut: { keys: 'C', context: 'canvas' },
  cursor: 'crosshair',
  icon: 'crop',
  optionsSchema: [
    {
      type: 'number',
      key: 'width',
      label: 'W',
      min: 1,
      max: 16384,
      step: 1,
      unit: 'px',
      default: 1,
    },
    {
      type: 'number',
      key: 'height',
      label: 'H',
      min: 1,
      max: 16384,
      step: 1,
      unit: 'px',
      default: 1,
    },
    { type: 'toggle', key: 'deleteCropped', label: 'Delete Cropped Pixels', default: true },
  ],
  onActivate(ctx) {
    const store = ctx.actions.store;
    unsubscribe?.();
    state = ctx.doc ? wholeCanvas(ctx.doc) : null;
    drag = null;
    show(store);
    unsubscribe = store.subscribe(() => sync(store));
  },
  onDeactivate() {
    unsubscribe?.();
    unsubscribe = null;
    state = null;
    drag = null;
    setCropPreview(null);
  },
  onPointerDown(p, ctx) {
    if (p.pointerType === 'mouse' && (p.buttons & 1) === 0) return;
    const s = ensureState(ctx.doc);
    const point = snap(p, ctx.doc);
    const handle = hitHandle(p, ctx, s.rect);
    let kind: DragKind;
    if (handle >= 0) kind = { kind: 'handle', index: handle };
    else if (!s.pristine && inside({ x: p.docX, y: p.docY }, s.rect)) kind = { kind: 'move' };
    else kind = { kind: 'new' };
    drag = { ...kind, pointerId: p.pointerId, start: point, startRect: { ...s.rect } };
    show(ctx.actions.store);
  },
  onPointerMove(p, ctx) {
    if (!drag || p.pointerId !== drag.pointerId || !matches(ctx.doc)) return;
    const rect = dragRect(drag, snap(p, ctx.doc), ctx.doc);
    if (drag.kind === 'new' && (rect.width === 0 || rect.height === 0)) return;
    state!.rect = rect;
    state!.pristine = false;
    show(ctx.actions.store);
  },
  onPointerUp(p, ctx) {
    if (!drag || p.pointerId !== drag.pointerId || !matches(ctx.doc)) return;
    const rect = dragRect(drag, snap(p, ctx.doc), ctx.doc);
    const kind = drag.kind;
    drag = null;
    if (rect.width === 0 || rect.height === 0) {
      // A click (or a collapsed rectangle): back to the whole canvas.
      if (kind === 'new') state = wholeCanvas(ctx.doc);
    } else {
      state!.rect = rect;
      state!.pristine = false;
    }
    show(ctx.actions.store);
  },
  onKey(e, ctx) {
    if (e.key === 'Escape') return reset(ctx.actions.store);
    if (e.key !== 'Enter') return false;
    if (!drag) commitCrop(ctx);
    return true;
  },
};
