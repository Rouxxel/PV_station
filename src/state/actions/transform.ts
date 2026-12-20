// Free Transform sessions (PRD §2.4): scale, rotate, flip and move the active pixel layer, or the
// selected pixels of it, then commit the result as ONE undoable `Free Transform` step.
//
// - Source: `beginTransform` lifts the pixels once. Without a selection the source is the
//   layer's visible content (cropped to its non-transparent bounds) and the rest of the layer is
//   transparent; with a selection the selected pixels are lifted as Move lifts them (the layer
//   keeps `alpha · (1 − s)`, the source carries `alpha · s`).
// - Preview: the store is never touched while the session is open. The renderer asks for
//   `transformPreview(store)` every frame and draws `resample(source, affine)` in place of the
//   layer buffer (on the GPU), so every change re-samples the untouched source: repeated
//   adjustments never accumulate resampling. The overlay pass draws `transformOverlay`.
// - Fields: x, y (where the source centre lands), signed scale factors, angle and the
//   interpolation (see `core/geometry/transform`). They are mirrored into the transform tool's
//   options (`toolOptions.transform`) so the options bar shows and edits them; an edit there is
//   picked up by a store subscription. W/H show in % (default) or px (`unit` option).
// - Commit (`commitTransform`): one CPU resample of the source with the final fields, placed
//   over the layer without the lifted pixels and recorded with `commitPixelCommand`. The layer
//   keeps its buffer size and offset: transformed pixels that fall outside the layer buffer (the
//   canvas, for document-sized layers) are clipped. A selection is transformed with the pixels.
//   Fields equal to the start record nothing unless the session opted into `commitIdentity`
//   (Place uses that because inserting the layer is itself the commit). `beforeCommit` runs
//   after the session is detached and just before the pixel edit, so a caller can record a
//   preceding structural step in the right history order.
// - Cancel (`cancelTransform`, Escape): the session just ends; the layer is byte-identical.
// - Outside changes: any change to the session's document, its layer buffer or the active
//   document cancels the session on the next microtask (undo, a layer switch, a menu command).
// - Ending: `onEnd` (given to `beginTransform`) runs after commit or cancel, e.g. to return to
//   the previous tool; `restoreTool: false` skips it (the tool itself is being switched away).

import { findLayer } from '../../core/document/ops';
import type {
  BufferId,
  Document,
  LayerId,
  PixelLayer,
  Rect,
  Selection,
} from '../../core/document/types';
import {
  invertMat3,
  multiplyMat3,
  resample,
  resampleAlpha,
  translateMap,
  type ResampleMethod,
} from '../../core/geometry/resample';
import {
  flipFields,
  handlePositions,
  HANDLE_IDS,
  identityFields,
  isIdentity,
  normalizeAngle,
  quadBounds,
  transformMatrix,
  transformQuad,
  type TransformFields,
} from '../../core/geometry/transform';
import type { Mat3, Point } from '../../core/geometry/viewport';
import { isEmpty, selectionFromAlpha } from '../../core/selection/selection';
import { getAppStore, type AppState, type AppStore } from '../store';
import { commitPixelCommand, type DocChange } from './history';
import { refuse } from './layers';
import { selectionClip } from './paint';
import { activeSelection, isQuickMaskState } from './selection';

type Pixels = Uint8ClampedArray | Uint8Array;

/** Id of the (toolbar-hidden) tool that handles the session's pointer and key input. */
export const TRANSFORM_TOOL_ID = 'transform';
export const FREE_TRANSFORM_LABEL = 'Free Transform';

/** Keys of the transform tool's options (the options bar fields). */
export const TRANSFORM_OPTION_KEYS = {
  x: 'x',
  y: 'y',
  width: 'w',
  height: 'h',
  unit: 'unit',
  angle: 'angle',
  interpolation: 'interpolation',
} as const;

export type SizeUnit = 'percent' | 'px';

export const DEFAULT_TRANSFORM_METHOD: ResampleMethod = 'bicubic';

/** The smallest extent (px) a numeric W/H may set; smaller values are rejected. */
const MIN_EXTENT_PX = 1;

export interface TransformSourcePixels {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/** What the renderer draws in place of the session's layer buffer. */
export interface TransformPreviewData {
  readonly bufferId: BufferId;
  /** The layer without the lifted pixels (layer-sized), or null = transparent. */
  readonly base: Pixels | null;
  readonly source: TransformSourcePixels;
  /** Layer buffer pixel → source pixel. */
  readonly inverse: Mat3;
  readonly method: ResampleMethod;
}

/** The bounding box the overlay draws (document px). */
export interface TransformOverlayData {
  /** Corners nw, ne, se, sw. */
  readonly quad: readonly Point[];
  readonly handles: readonly Point[];
}

export type TransformEndReason = 'commit' | 'cancel';

export interface BeginTransformOptions {
  /** Called once the session ends (unless ended with `restoreTool: false`). */
  onEnd?: (reason: TransformEndReason) => void;
  /**
   * Runs after the session is detached and just before its pixels commit. A true return means
   * the hook recorded a history step (used by Place to put `Place` before `Free Transform`).
   */
  beforeCommit?: () => boolean | void;
  /** Committing unchanged fields still counts as a commit instead of a no-change cancel. */
  commitIdentity?: boolean;
}

export interface EndTransformOptions {
  /** Run the session's `onEnd` (default true). */
  restoreTool?: boolean;
}

interface Session {
  store: AppStore;
  documentId: string;
  layerId: LayerId;
  bufferId: BufferId;
  layer: { width: number; height: number; offsetX: number; offsetY: number };
  /** The document and layer buffer at the start (the session's undo state). */
  doc: Document;
  before: Pixels;
  base: Uint8ClampedArray | null;
  source: TransformSourcePixels;
  /** Document-space rectangle of the source. */
  sourceRect: Rect;
  selection: Selection | null;
  fields: TransformFields;
  method: ResampleMethod;
  unit: SizeUnit;
  /** Option values this module last wrote (edits are detected against them). */
  written: Record<string, number | string>;
  preview: TransformPreviewData | null;
  overlay: TransformOverlayData | null;
  onEnd: ((reason: TransformEndReason) => void) | undefined;
  beforeCommit: (() => boolean | void) | undefined;
  commitIdentity: boolean;
  unsubscribe: () => void;
}

let session: Session | null = null;
/** True while this module writes the tool options (its own subscription ignores that). */
let writing = false;
let lastUnit: SizeUnit = 'percent';
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Calls `listener` whenever a session starts, changes or ends; returns the unsubscribe. */
export function subscribeTransform(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isTransforming(): boolean {
  return session !== null;
}

/** The unit W/H show in (the open session's, else the last one used). */
export function transformSizeUnit(): SizeUnit {
  return session?.unit ?? lastUnit;
}

/** The open session's fields and source rectangle, or null. */
export function transformState(): {
  fields: TransformFields;
  source: Rect;
  method: ResampleMethod;
} | null {
  const s = session;
  return s ? { fields: s.fields, source: s.sourceRect, method: s.method } : null;
}

function transformableLayer(doc: Document): PixelLayer | null {
  if (doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  return layer?.kind === 'pixel' && layer.visible ? layer : null;
}

/** Menu `enabled`: an active visible pixel layer, outside Quick Mask, no session open. */
export function canTransform(state: AppState): boolean {
  if (session !== null || isQuickMaskState(state)) return false;
  const id = state.activeDocumentId;
  const doc = id === null ? undefined : state.documents[id]?.doc;
  return !!doc && transformableLayer(doc) !== null;
}

/** Bounds of the pixels with alpha > 0 in a straight RGBA buffer, or null. */
function contentBounds(pixels: Pixels, width: number, height: number): Rect | null {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] === 0) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

function crop(pixels: Pixels, width: number, rect: Rect): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y++) {
    const from = ((rect.y + y) * width + rect.x) * 4;
    out.set(pixels.subarray(from, from + rect.width * 4), y * rect.width * 4);
  }
  return out;
}

/**
 * Splits the layer into the part that stays (`base`) and the lifted source pixels (layer-space
 * bounds `rect`). Null when nothing visible would be transformed.
 */
function liftSource(
  buffer: Pixels,
  layer: PixelLayer,
  selection: Selection | null,
): { base: Uint8ClampedArray | null; pixels: Uint8ClampedArray; rect: Rect } | null {
  const { width, height } = layer;
  if (!selection) {
    const rect = contentBounds(buffer, width, height);
    return rect ? { base: null, pixels: crop(buffer, width, rect), rect } : null;
  }
  const clip = selectionClip(selection, layer);
  const base = new Uint8ClampedArray(buffer);
  const floating = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = clip[i]!;
    if (s === 0) continue;
    const o = i * 4;
    const a = buffer[o + 3]!;
    if (a === 0) continue;
    const lifted = Math.round((a * s) / 255);
    const kept = a - lifted;
    base[o + 3] = kept;
    if (kept === 0) base.fill(0, o, o + 3);
    if (lifted === 0) continue;
    floating[o] = buffer[o]!;
    floating[o + 1] = buffer[o + 1]!;
    floating[o + 2] = buffer[o + 2]!;
    floating[o + 3] = lifted;
  }
  const rect = contentBounds(floating, width, height);
  return rect ? { base, pixels: crop(floating, width, rect), rect } : null;
}

/**
 * Opens a Free Transform session on the active pixel layer (or its selected pixels). Returns
 * false, changing nothing, when there is no document, the layer cannot be transformed (locked
 * layers show `LAYER LOCKED`, hidden or non-pixel layers their notice), there is nothing visible
 * to transform, Quick Mask is on, or a session is already open.
 */
export function beginTransform(
  store: AppStore = getAppStore(),
  options: BeginTransformOptions = {},
): boolean {
  if (session) return false;
  const state = store.getState();
  if (isQuickMaskState(state)) return false;
  const documentId = state.activeDocumentId;
  const doc = documentId === null ? undefined : state.documents[documentId]?.doc;
  if (!doc || documentId === null || doc.activeLayerId === null) return false;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  if (!layer) return false;
  if (layer.kind !== 'pixel') return refuse('NOT A PIXEL LAYER');
  if (layer.locked) return refuse('LAYER LOCKED');
  if (!layer.visible) return refuse('LAYER HIDDEN');
  const before = state.bufferStore.get(layer.buffer);
  if (!before || before.length !== layer.width * layer.height * 4) return false;
  const selection = activeSelection(doc);
  const lifted = liftSource(before, layer, selection);
  if (!lifted) return false;
  const sourceRect = {
    x: lifted.rect.x + layer.offsetX,
    y: lifted.rect.y + layer.offsetY,
    width: lifted.rect.width,
    height: lifted.rect.height,
  };
  const s: Session = {
    store,
    documentId,
    layerId: layer.id,
    bufferId: layer.buffer,
    layer: {
      width: layer.width,
      height: layer.height,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
    },
    doc,
    before,
    base: lifted.base,
    source: { pixels: lifted.pixels, width: lifted.rect.width, height: lifted.rect.height },
    sourceRect,
    selection,
    fields: identityFields(sourceRect),
    method: storedMethod(store),
    unit: lastUnit,
    written: {},
    preview: null,
    overlay: null,
    onEnd: options.onEnd,
    beforeCommit: options.beforeCommit,
    commitIdentity: options.commitIdentity ?? false,
    unsubscribe: () => {},
  };
  session = s;
  s.unsubscribe = watchStore(s);
  refresh(s);
  return true;
}

function storedOptions(store: AppStore): Record<string, unknown> {
  const stored = store.getState().toolOptions[TRANSFORM_TOOL_ID];
  return typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
}

function storedMethod(store: AppStore): ResampleMethod {
  const value = storedOptions(store)[TRANSFORM_OPTION_KEYS.interpolation];
  return value === 'nearest' || value === 'bilinear' || value === 'bicubic'
    ? value
    : DEFAULT_TRANSFORM_METHOD;
}

/** The option values that show `s`'s fields. */
function optionValues(s: Session): Record<string, number | string> {
  const { fields, source, unit } = s;
  const k = TRANSFORM_OPTION_KEYS;
  return {
    [k.x]: fields.x,
    [k.y]: fields.y,
    [k.width]: unit === 'percent' ? fields.scaleX * 100 : fields.scaleX * source.width,
    [k.height]: unit === 'percent' ? fields.scaleY * 100 : fields.scaleY * source.height,
    [k.unit]: unit,
    [k.angle]: normalizeAngle(fields.angle),
    [k.interpolation]: s.method,
  };
}

/** Re-derives the preview and overlay, mirrors the fields into the options and notifies. */
function refresh(s: Session): void {
  const forward = transformMatrix(s.sourceRect, s.fields);
  s.preview = {
    bufferId: s.bufferId,
    base: s.base,
    source: s.source,
    inverse: layerInverse(s, forward),
    method: s.method,
  };
  const handles = handlePositions(s.sourceRect, s.fields);
  s.overlay = {
    quad: transformQuad(s.sourceRect, s.fields),
    handles: HANDLE_IDS.map((id) => handles[id]),
  };
  writeOptions(s);
  notify();
}

/** Layer buffer pixel → source pixel for the forward map `forward`. */
function layerInverse(s: Session, forward: Mat3): Mat3 {
  const toDoc = translateMap(s.layer.offsetX, s.layer.offsetY);
  const toSource = translateMap(-s.sourceRect.x, -s.sourceRect.y);
  return multiplyMat3(toSource, multiplyMat3(invertMat3(forward), toDoc));
}

function writeOptions(s: Session): void {
  const values = optionValues(s);
  s.written = values;
  const { toolOptions } = s.store.getState();
  writing = true;
  try {
    s.store.setState({
      toolOptions: {
        ...toolOptions,
        [TRANSFORM_TOOL_ID]: { ...storedOptions(s.store), ...values },
      },
    });
  } finally {
    writing = false;
  }
}

/** Applies option edits (values that differ from what this module last wrote). */
function applyOptions(s: Session): void {
  const stored = storedOptions(s.store);
  const k = TRANSFORM_OPTION_KEYS;
  const changed = (key: string) => key in stored && stored[key] !== s.written[key];
  let fields = s.fields;
  const number = (key: string) => {
    const value = stored[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  if (changed(k.unit)) {
    const unit = stored[k.unit];
    if (unit === 'percent' || unit === 'px') {
      s.unit = unit;
      lastUnit = unit;
    }
  } else {
    if (changed(k.x) && number(k.x) !== null) fields = { ...fields, x: number(k.x)! };
    if (changed(k.y) && number(k.y) !== null) fields = { ...fields, y: number(k.y)! };
    for (const [key, axis, extent] of [
      [k.width, 'scaleX', s.source.width],
      [k.height, 'scaleY', s.source.height],
    ] as const) {
      const value = changed(key) ? number(key) : null;
      if (value === null) continue;
      const scale = s.unit === 'percent' ? value / 100 : value / extent;
      if (Math.abs(scale * extent) >= MIN_EXTENT_PX) fields = { ...fields, [axis]: scale };
    }
    if (changed(k.angle) && number(k.angle) !== null) {
      fields = { ...fields, angle: normalizeAngle(number(k.angle)!) };
    }
    if (changed(k.interpolation)) {
      const method = stored[k.interpolation];
      if (method === 'nearest' || method === 'bilinear' || method === 'bicubic') s.method = method;
    }
  }
  s.fields = fields;
  refresh(s);
}

/** True while the store still shows the session's document and layer buffer as they began. */
function intact(s: Session): boolean {
  const state = s.store.getState();
  return (
    state.activeDocumentId === s.documentId &&
    state.documents[s.documentId]?.doc === s.doc &&
    state.bufferStore.get(s.bufferId) === s.before
  );
}

function watchStore(s: Session): () => void {
  let cancelling = false;
  return s.store.subscribe((state, previous) => {
    if (writing || session !== s || cancelling) return;
    if (!intact(s)) {
      cancelling = true;
      queueMicrotask(() => {
        if (session === s) endSession(s, 'cancel', true);
      });
      return;
    }
    if (state.toolOptions[TRANSFORM_TOOL_ID] !== previous.toolOptions[TRANSFORM_TOOL_ID]) {
      applyOptions(s);
    }
  });
}

function endSession(s: Session, reason: TransformEndReason, restoreTool: boolean): void {
  if (session !== s) return;
  session = null;
  s.unsubscribe();
  notify();
  if (restoreTool) s.onEnd?.(reason);
}

/** Previews new fields (no history). Ignored without a session or for a degenerate scale. */
export function setTransformFields(fields: TransformFields): void {
  const s = session;
  if (!s) return;
  if (
    !Number.isFinite(fields.x) ||
    !Number.isFinite(fields.y) ||
    !Number.isFinite(fields.angle) ||
    Math.abs(fields.scaleX * s.sourceRect.width) < 1e-6 ||
    Math.abs(fields.scaleY * s.sourceRect.height) < 1e-6
  ) {
    return;
  }
  s.fields = { ...fields, angle: normalizeAngle(fields.angle) };
  refresh(s);
}

export function setTransformMethod(method: ResampleMethod): void {
  const s = session;
  if (!s || s.method === method) return;
  s.method = method;
  refresh(s);
}

/** Flips the open session along the box's own axis. */
export function flipTransform(axis: 'horizontal' | 'vertical'): void {
  const s = session;
  if (s) setTransformFields(flipFields(s.fields, axis));
}

/** Ends the session without changing anything (Escape / ✕). */
export function cancelTransform(options: EndTransformOptions = {}): void {
  const s = session;
  if (s) endSession(s, 'cancel', options.restoreTool ?? true);
}

/**
 * The layer after the transform: `base` (or transparent) with one resample of `source` placed
 * over it (straight-alpha source-over), clipped to the layer buffer, plus the changed rect in
 * layer pixels (null when nothing changed). Pure: exported for tests.
 */
export function renderTransform(input: {
  layer: { width: number; height: number; offsetX: number; offsetY: number };
  base: Pixels | null;
  source: TransformSourcePixels;
  sourceRect: Rect;
  fields: TransformFields;
  method: ResampleMethod;
}): { pixels: Uint8ClampedArray; rect: Rect | null } {
  const { layer, base, source, sourceRect, fields, method } = input;
  const { width, height, offsetX, offsetY } = layer;
  const out = base ? new Uint8ClampedArray(base) : new Uint8ClampedArray(width * height * 4);
  const forward = transformMatrix(sourceRect, fields);
  const bounds = quadBounds(transformQuad(sourceRect, fields));
  // Layer-space destination box, padded for the bicubic footprint, clipped to the layer.
  const dst = clip(
    Math.floor(bounds.x - offsetX) - 2,
    Math.floor(bounds.y - offsetY) - 2,
    Math.ceil(bounds.x + bounds.width - offsetX) + 2,
    Math.ceil(bounds.y + bounds.height - offsetY) + 2,
    width,
    height,
  );
  if (dst) {
    const inverse = multiplyMat3(
      translateMap(-sourceRect.x, -sourceRect.y),
      multiplyMat3(invertMat3(forward), translateMap(offsetX + dst.x, offsetY + dst.y)),
    );
    const patch = resample(
      source.pixels,
      source.width,
      source.height,
      dst.width,
      dst.height,
      inverse,
      method,
    );
    placeOver(out, width, patch, dst);
  }
  const lifted = {
    x: sourceRect.x - offsetX,
    y: sourceRect.y - offsetY,
    width: sourceRect.width,
    height: sourceRect.height,
  };
  return { pixels: out, rect: dst ? union(lifted, dst) : lifted };
}

/** The box [left, right) × [top, bottom) clipped to `width × height`, or null when empty. */
function clip(
  left: number,
  top: number,
  right: number,
  bottom: number,
  width: number,
  height: number,
): Rect | null {
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  const r = Math.min(width, right);
  const b = Math.min(height, bottom);
  return r > x && b > y ? { x, y, width: r - x, height: b - y } : null;
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** Straight-alpha source-over of `patch` (rect-sized) onto `out` (row width `width`). */
function placeOver(out: Uint8ClampedArray, width: number, patch: Uint8ClampedArray, rect: Rect) {
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const i = (y * rect.width + x) * 4;
      const fa = patch[i + 3]!;
      if (fa === 0) continue;
      const d = ((rect.y + y) * width + rect.x + x) * 4;
      const da = out[d + 3]!;
      if (fa === 255 || da === 0) {
        out[d] = patch[i]!;
        out[d + 1] = patch[i + 1]!;
        out[d + 2] = patch[i + 2]!;
        out[d + 3] = fa;
        continue;
      }
      const as = fa / 255;
      const keep = (da / 255) * (1 - as);
      const ao = as + keep;
      for (let c = 0; c < 3; c++) {
        out[d + c] = Math.round((patch[i + c]! * as + out[d + c]! * keep) / ao);
      }
      out[d + 3] = Math.round(ao * 255);
    }
  }
}

/** The selection carried through the transform (bilinear), or null when it left the canvas. */
function transformedSelection(selection: Selection, forward: Mat3): Selection | null {
  const { width, height, alpha } = selection;
  const moved = resampleAlpha(alpha, width, height, width, height, invertMat3(forward), 'bilinear');
  const next = selectionFromAlpha(width, height, moved);
  return isEmpty(next) ? null : next;
}

/**
 * Commits the open session as ONE `Free Transform` step (Enter / ✓): one resample of the
 * untouched source with the final fields. Resolves to true when a step was recorded; false
 * without a session or when unchanged fields end a normal session. The store changes
 * synchronously.
 */
export function commitTransform(options: EndTransformOptions = {}): Promise<boolean> {
  const s = session;
  if (!s) return Promise.resolve(false);
  const restoreTool = options.restoreTool ?? true;
  if (!intact(s)) {
    endSession(s, 'cancel', restoreTool);
    return Promise.resolve(false);
  }
  const identity = isIdentity(s.sourceRect, s.fields);
  if (identity && !s.commitIdentity) {
    endSession(s, 'cancel', restoreTool);
    return Promise.resolve(false);
  }
  // Detach first: the commit's own store change must not cancel the session.
  session = null;
  s.unsubscribe();
  const prepared = s.beforeCommit?.() === true;
  if (identity) {
    notify();
    if (restoreTool) s.onEnd?.('commit');
    return Promise.resolve(prepared);
  }
  const { pixels, rect } = renderTransform(s);
  let docChange: DocChange | undefined;
  if (s.selection) {
    const original = s.selection;
    const moved = transformedSelection(original, transformMatrix(s.sourceRect, s.fields));
    docChange = {
      apply: (doc) => ({ ...doc, selection: moved }),
      revert: (doc) => ({ ...doc, selection: original }),
    };
  }
  const recorded = rect
    ? commitPixelCommand(
        {
          label: FREE_TRANSFORM_LABEL,
          bufferId: s.bufferId,
          rect,
          before: s.before,
          after: pixels,
          ...(docChange ? { docChange } : {}),
          layout: { width: s.layer.width, channels: 4 },
        },
        s.store,
      )
    : Promise.resolve(false);
  notify();
  if (restoreTool) s.onEnd?.('commit');
  return recorded;
}

/** The renderer's preview of the open session when it belongs to `store`'s active document. */
export function transformPreview(store: AppStore = getAppStore()): TransformPreviewData | null {
  const s = session;
  if (!s || s.store !== store || store.getState().activeDocumentId !== s.documentId) return null;
  return s.preview;
}

/** The overlay box of the open session when it belongs to `store`'s active document. */
export function transformOverlay(store: AppStore = getAppStore()): TransformOverlayData | null {
  const s = session;
  if (!s || s.store !== store || store.getState().activeDocumentId !== s.documentId) return null;
  return s.overlay;
}
