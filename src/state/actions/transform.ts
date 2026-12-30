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

import { retainsPixelSource } from '../../core/document/imageOps';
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
  transformMatrix,
  transformQuad,
  type TransformFields,
} from '../../core/geometry/transform';
import type { Mat3, Point } from '../../core/geometry/viewport';
import {
  handleTransformRequest,
  type TransformRequest,
  type TransformResponse,
  type RenderedTransform,
} from '../../core/geometry/transformRequest';
import type { TransformSourcePixels } from '../../core/geometry/transformPixels';
import { copyForWorker, runWorkerTask, transferBuffers } from '../../core/workerTask';
export { renderTransform, type TransformSourcePixels } from '../../core/geometry/transformPixels';
import { getAppStore, type AppState, type AppStore } from '../store';
import { commitPixelCommand, type DocChange } from './history';
import { refuse } from './layers';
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
let opening: AbortController | null = null;
let rendering: AbortController | null = null;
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

// An operation such as framing must leave provisional Place pixels alone while they are lifted.
export function hasTransformWork(): boolean {
  return session !== null || opening !== null;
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
  if (session !== null || opening !== null || isQuickMaskState(state)) return false;
  const id = state.activeDocumentId;
  const doc = id === null ? undefined : state.documents[id]?.doc;
  if (!doc) return false;
  const layer = transformableLayer(doc);
  return layer !== null && !retainsPixelSource(layer);
}

/**
 * Opens a Free Transform session on the active pixel layer (or its selected pixels). Returns
 * false, changing nothing, when there is no document, the layer cannot be transformed (locked
 * layers show `LAYER LOCKED`, hidden or non-pixel layers their notice), there is nothing visible
 * to transform, Quick Mask is on, or a session is already open.
 */
export async function beginTransform(
  store: AppStore = getAppStore(),
  options: BeginTransformOptions = {},
): Promise<boolean> {
  if (session || opening) return false;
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
  if (retainsPixelSource(layer)) return false;
  const before = state.bufferStore.get(layer.buffer);
  if (!before || before.length !== layer.width * layer.height * 4) return false;
  const selection = activeSelection(doc);
  const request: TransformRequest = { kind: 'lift', pixels: before, layer, selection };
  let lifted: Extract<TransformResponse, { kind: 'lift' }>['value'];
  if (shouldOffloadTransform(before, selection, 256 * 1024)) {
    const job = new AbortController();
    opening = job;
    const previousTool = state.activeToolId;
    const unsubscribe = store.subscribe((current) => {
      if (
        current.activeDocumentId !== documentId ||
        current.documents[documentId]?.doc !== doc ||
        current.bufferStore.get(layer.buffer) !== before ||
        current.activeToolId !== previousTool ||
        isQuickMaskState(current)
      )
        job.abort();
    });
    try {
      const result = await transformInWorker(request, job.signal);
      if (result.kind !== 'lift' || job.signal.aborted) return false;
      lifted = result.value;
    } catch (error) {
      if (!job.signal.aborted) console.warn('Free Transform preparation failed', error);
      options.onEnd?.('cancel');
      return false;
    } finally {
      unsubscribe();
      if (opening === job) opening = null;
    }
  } else {
    const result = handleTransformRequest(request);
    if (result.kind !== 'lift') return false;
    lifted = result.value;
  }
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
    if (
      !rendering &&
      state.toolOptions[TRANSFORM_TOOL_ID] !== previous.toolOptions[TRANSFORM_TOOL_ID]
    ) {
      applyOptions(s);
    }
  });
}

function endSession(s: Session, reason: TransformEndReason, restoreTool: boolean): void {
  if (session !== s) return;
  rendering?.abort();
  session = null;
  s.unsubscribe();
  notify();
  if (restoreTool) s.onEnd?.(reason);
}

/** Previews new fields (no history). Ignored without a session or for a degenerate scale. */
export function setTransformFields(fields: TransformFields): void {
  const s = session;
  if (!s || rendering) return;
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
  if (!s || rendering || s.method === method) return;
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
  opening?.abort();
  const s = session;
  if (s) endSession(s, 'cancel', options.restoreTool ?? true);
}

/**
 * Commits the open session as ONE `Free Transform` step (Enter / ✓): one resample of the
 * untouched source with the final fields. Resolves to true when a step was recorded; false
 * without a session or when unchanged fields end a normal session. The store changes
 * after the pixels are prepared and the source still matches.
 */
export async function commitTransform(options: EndTransformOptions = {}): Promise<boolean> {
  const s = session;
  if (!s || rendering) return false;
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
  let rendered: RenderedTransform | null = null;
  if (!identity) {
    const request: TransformRequest = {
      kind: 'render',
      layer: s.layer,
      base: s.base,
      source: s.source,
      sourceRect: s.sourceRect,
      fields: s.fields,
      method: s.method,
      selection: s.selection,
    };
    if (shouldOffloadTransform(s.before, s.selection, 64 * 1024)) {
      const job = new AbortController();
      rendering = job;
      try {
        const result = await transformInWorker(request, job.signal);
        if (result.kind !== 'render' || job.signal.aborted || !intact(s)) return false;
        rendered = result.value;
      } catch (error) {
        if (!job.signal.aborted) {
          console.warn('Free Transform rendering failed', error);
          endSession(s, 'cancel', restoreTool);
        }
        return false;
      } finally {
        if (rendering === job) rendering = null;
      }
    } else {
      const result = handleTransformRequest(request);
      if (result.kind === 'render') rendered = result.value;
    }
  }
  // Detach before the Place hook and pixel edit so they cannot cancel their own transform.
  session = null;
  s.unsubscribe();
  const prepared = s.beforeCommit?.() === true;
  if (!rendered) {
    notify();
    if (restoreTool) s.onEnd?.('commit');
    return prepared;
  }
  const { pixels, rect } = rendered;
  let docChange: DocChange | undefined;
  if (s.selection) {
    const original = s.selection;
    const moved = rendered.selection;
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

function shouldOffloadTransform(
  pixels: Pixels,
  selection: Selection | null,
  maxMainThreadBytes: number,
): boolean {
  return (
    typeof Worker !== 'undefined' &&
    Math.max(pixels.byteLength, selection?.alpha.byteLength ?? 0) > maxMainThreadBytes
  );
}

export async function transformInWorker(
  request: TransformRequest,
  signal: AbortSignal,
): Promise<Exclude<TransformResponse, { kind: 'error' }>> {
  const selection = request.selection
    ? { ...request.selection, alpha: await copyForWorker(request.selection.alpha, signal) }
    : null;
  const arrays: Pixels[] = selection ? [selection.alpha] : [];
  let owned: TransformRequest;
  if (request.kind === 'lift') {
    const pixels = await copyForWorker(request.pixels, signal);
    owned = { ...request, pixels, selection };
    arrays.push(pixels);
  } else {
    const pixels = await copyForWorker(request.source.pixels, signal);
    const base = request.base ? await copyForWorker(request.base, signal) : null;
    owned = { ...request, source: { ...request.source, pixels }, base, selection };
    arrays.push(pixels);
    if (base) arrays.push(base);
  }
  signal.throwIfAborted();
  const worker = new Worker(
    new URL('../../core/geometry/transformPixels.worker.ts', import.meta.url),
    { type: 'module' },
  );
  const response = await runWorkerTask<TransformRequest, TransformResponse>(
    worker,
    owned,
    transferBuffers(arrays),
    signal,
  );
  if (response.kind === 'error') throw new Error(response.message);
  return response;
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
