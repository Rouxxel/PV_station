// Brush and Eraser strokes (PRD §2.5): `beginStroke` opens a session on the active layer,
// `strokeTo` turns pointer samples into dabs that the view's renderer previews on the next
// frame, and `endStroke` reads the changed rectangle back and records it as ONE pixel command
// (`commitPixelCommand`), so a whole stroke is one history step.
//
// - Coordinates: points arrive in document pixels and are translated into the target buffer's
//   pixels (pixel layers subtract their offset); the renderer clips dabs to the buffer bounds.
// - Before content: buffers are replaced, never mutated, so the buffer array current at
//   `beginStroke` IS the before state. Nothing is copied up front; `commitPixelCommand` keeps
//   only the stroke's dirty rect of it.
// - Refusals: a locked, hidden or non-pixel active layer (or no layer, no document, no GPU)
//   makes `beginStroke` return false and do nothing else. There is no status line for messages
//   yet, so refusing quietly (and without console output) is the documented behaviour.
// - Targets: `resolveTarget` turns the paint target (`masks.ts`, `'layer'` or `'mask'`) into a
//   buffer. Mask targets are the document-sized 8-bit mask of the active layer: the Brush paints
//   the colour's luminance (black hides, white reveals), the Eraser paints black (PRD §2.5).
// - Selection: with an active selection the stroke is clipped by it (PRD §2.4). Its document-space
//   coverage is cut out in the target's own pixels (`selectionClip`, layer offset applied; target
//   pixels outside the document count as unselected) and handed to the renderer as `clip`.
// - Quick Mask (`selection.ts`): while it is on, every stroke paints the Quick Mask buffer instead
//   (whatever the layer or paint target; white selects, black masks), is not clipped by the
//   selection it edits and is recorded by `commitQuickMaskStroke` (never marks the document dirty).

import {
  StrokeState,
  type BrushMode,
  type BrushParams,
  type Rgb8,
  type StrokePoint,
} from '../../core/brush/dabs';
import { findLayer } from '../../core/document/ops';
import type { BufferId, Document, Rect, Selection } from '../../core/document/types';
import type { StrokeRenderer } from '../../tools/types';
import { getAppStore, type AppStore } from '../store';
import { commitPixelCommand } from './history';
import { getPaintTarget, type PaintTarget } from './masks';
import {
  activeSelection,
  commitQuickMaskStroke,
  QUICK_MASK_BUFFER_ID,
  quickMaskAlpha,
} from './selection';

export type { PaintTarget } from './masks';

/** Brush options in model units: size in px, the rest 0..1. */
export type StrokeBrush = Pick<
  BrushParams,
  'size' | 'hardness' | 'opacity' | 'flow' | 'pressureSize' | 'pressureOpacity'
> &
  Partial<Pick<BrushParams, 'spacing' | 'shape'>>;

export interface BeginStrokeParams {
  /** The view's stroke session API (`ToolContext.renderer`); members may be missing. */
  renderer: Partial<StrokeRenderer>;
  mode: BrushMode;
  brush: StrokeBrush;
  /** Paint colour (the foreground colour for the Brush). Ignored when erasing. */
  color: Rgb8;
  /** Defaults to the document's paint target (`masks.ts`). */
  target?: PaintTarget;
  store?: AppStore;
}

/** A resolved paint target: the buffer, its shape and where it sits in the document. */
interface ResolvedTarget {
  bufferId: BufferId;
  width: number;
  height: number;
  channels: 1 | 4;
  offsetX: number;
  offsetY: number;
}

interface ActiveStroke {
  store: AppStore;
  documentId: string;
  renderer: StrokeRenderer;
  label: 'Brush' | 'Eraser';
  target: ResolvedTarget;
  /** The buffer array when the stroke began (its before state). */
  before: Uint8ClampedArray | Uint8Array;
  state: StrokeState;
  /** True when the stroke paints the Quick Mask buffer. */
  quickMask: boolean;
}

let active: ActiveStroke | null = null;

/** The pixels (or mask) a stroke on `doc`'s active layer paints into, or null when it may not paint. */
export function resolveTarget(doc: Document, target: PaintTarget = 'layer'): ResolvedTarget | null {
  if (doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  if (!layer || layer.locked || !layer.visible) return null;
  if (target === 'mask') {
    // Masks of any layer kind are document-sized and painted even while disabled.
    if (!layer.mask) return null;
    return {
      bufferId: layer.mask.buffer,
      width: doc.width,
      height: doc.height,
      channels: 1,
      offsetX: 0,
      offsetY: 0,
    };
  }
  if (layer.kind !== 'pixel') return null;
  return {
    bufferId: layer.buffer,
    width: layer.width,
    height: layer.height,
    channels: 4,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
  };
}

/** The Quick Mask buffer of `doc` as a stroke target (document-sized, 8-bit, at 0,0). */
export function quickMaskTarget(doc: Pick<Document, 'width' | 'height'>): ResolvedTarget {
  return {
    bufferId: QUICK_MASK_BUFFER_ID,
    width: doc.width,
    height: doc.height,
    channels: 1,
    offsetX: 0,
    offsetY: 0,
  };
}

/**
 * The selection's coverage in a target's own pixels (`width × height` bytes, the target placed at
 * `offsetX/offsetY` in the document); pixels outside the document get 0. A document-sized target
 * at 0,0 shares the selection's array.
 */
export function selectionClip(
  selection: Selection,
  target: Pick<ResolvedTarget, 'width' | 'height' | 'offsetX' | 'offsetY'>,
): Uint8Array {
  const { width, height, offsetX, offsetY } = target;
  if (offsetX === 0 && offsetY === 0 && width === selection.width && height === selection.height) {
    return selection.alpha;
  }
  const clip = new Uint8Array(width * height);
  const x0 = Math.max(0, -offsetX);
  const x1 = Math.min(width, selection.width - offsetX);
  if (x1 <= x0) return clip;
  for (let y = 0; y < height; y++) {
    const docY = y + offsetY;
    if (docY < 0 || docY >= selection.height) continue;
    const from = docY * selection.width + offsetX;
    clip.set(selection.alpha.subarray(from + x0, from + x1), y * width + x0);
  }
  return clip;
}

function isStrokeRenderer(renderer: Partial<StrokeRenderer>): renderer is StrokeRenderer {
  return (
    typeof renderer.beginStroke === 'function' &&
    typeof renderer.addStrokeDabs === 'function' &&
    typeof renderer.endStroke === 'function' &&
    typeof renderer.cancelStroke === 'function'
  );
}

/** True while a stroke is open. */
export function isStroking(): boolean {
  return active !== null;
}

/**
 * Opens a stroke on the active document's active layer. Returns false (changing nothing) when
 * there is no document, the layer is locked, hidden or not a pixel layer, or the view cannot
 * render strokes. An open stroke is cancelled first.
 */
export function beginStroke(params: BeginStrokeParams): boolean {
  cancelStroke();
  const store = params.store ?? getAppStore();
  const { renderer } = params;
  if (!isStrokeRenderer(renderer)) return false;
  const state = store.getState();
  const documentId = state.activeDocumentId;
  const entry = documentId === null ? undefined : state.documents[documentId];
  if (documentId === null || !entry) return false;
  const quickMask = quickMaskAlpha(store);
  const target = quickMask
    ? quickMaskTarget(entry.doc)
    : resolveTarget(entry.doc, params.target ?? getPaintTarget(documentId, entry.doc));
  if (!target) return false;
  const before = quickMask ?? state.bufferStore.get(target.bufferId);
  if (!before || before.length !== target.width * target.height * target.channels) return false;

  const { brush, mode, color } = params;
  // A Quick Mask stroke edits the selection itself, so the selection does not clip it.
  const selection = quickMask ? null : activeSelection(entry.doc);
  const started = renderer.beginStroke(target.bufferId, {
    hardness: brush.hardness,
    shape: brush.shape ?? 'round',
    opacity: brush.opacity,
    mode,
    color,
    ...(selection ? { clip: selectionClip(selection, target) } : {}),
  });
  if (!started) return false;
  active = {
    store,
    documentId,
    renderer,
    label: mode === 'erase' ? 'Eraser' : 'Brush',
    target,
    before,
    state: new StrokeState({
      size: brush.size,
      flow: brush.flow,
      spacing: brush.spacing ?? 0.1,
      pressureSize: brush.pressureSize,
      pressureOpacity: brush.pressureOpacity,
    }),
    quickMask: quickMask !== null,
  };
  return true;
}

/** Adds pointer samples (document px, pressure 0..1) to the open stroke. */
export function strokeTo(points: readonly StrokePoint[]): void {
  const stroke = active;
  if (!stroke) return;
  const { offsetX, offsetY } = stroke.target;
  const dabs = points.flatMap((point) =>
    stroke.state.addPoint({ x: point.x - offsetX, y: point.y - offsetY, pressure: point.pressure }),
  );
  // Brush spacing means many input samples advance the stroke without emitting a dab. Still hand
  // those samples to the renderer: presenting on the input cadence keeps pointer latency bounded,
  // while an unchanged stroke reuses the retained composite and costs only the final canvas pass.
  stroke.renderer.addStrokeDabs(dabs);
}

/** `pixels` (a `rect`-sized block) pasted into a copy of `buffer`. */
function pasteRect(
  buffer: Uint8ClampedArray | Uint8Array,
  width: number,
  channels: number,
  rect: Rect,
  pixels: Uint8ClampedArray | Uint8Array,
): Uint8ClampedArray | Uint8Array {
  const out = buffer.slice();
  const row = rect.width * channels;
  for (let y = 0; y < rect.height; y++) {
    const from = y * row;
    out.set(pixels.subarray(from, from + row), ((rect.y + y) * width + rect.x) * channels);
  }
  return out;
}

function sameRect(
  buffer: Uint8ClampedArray | Uint8Array,
  width: number,
  channels: number,
  rect: Rect,
  pixels: Uint8ClampedArray | Uint8Array,
): boolean {
  const row = rect.width * channels;
  for (let y = 0; y < rect.height; y++) {
    const start = ((rect.y + y) * width + rect.x) * channels;
    for (let i = 0; i < row; i++) {
      if (buffer[start + i] !== pixels[y * row + i]) return false;
    }
  }
  return true;
}

/**
 * Closes the open stroke: reads the changed pixels back, makes them the layer's new buffer and
 * records one history step labelled Brush or Eraser. Resolves to true when a step was recorded
 * (false for no stroke, a stroke that changed no pixel, or a document that went away).
 */
export async function endStroke(): Promise<boolean> {
  const stroke = active;
  active = null;
  if (!stroke) return false;
  const readback = stroke.renderer.endStroke();
  if (!readback) return false;
  const { store, target, before } = stroke;
  const state = store.getState();
  const current = stroke.quickMask ? quickMaskAlpha(store) : state.bufferStore.get(target.bufferId);
  // The stroke belongs to its document and buffer version; anything else was replaced under it.
  if (state.activeDocumentId !== stroke.documentId || current !== before) return false;
  const { rect, pixels } = readback;
  if (pixels.length !== rect.width * rect.height * target.channels) return false;
  if (sameRect(before, target.width, target.channels, rect, pixels)) return false;
  const after = pasteRect(before, target.width, target.channels, rect, pixels);
  if (stroke.quickMask) {
    return commitQuickMaskStroke(
      stroke.label,
      rect,
      before as Uint8Array,
      after as Uint8Array,
      store,
    );
  }
  return commitPixelCommand(
    {
      label: stroke.label,
      bufferId: target.bufferId,
      rect,
      before,
      after,
      layout: { width: target.width, channels: target.channels },
    },
    store,
  );
}

/** Drops the open stroke without changing the document. */
export function cancelStroke(): void {
  const stroke = active;
  active = null;
  stroke?.renderer.cancelStroke();
}
