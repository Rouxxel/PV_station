// Adjustment-layer creation and parameter edits.
//
// Parameter gestures follow the same contract as opacity drags: `previewAdjustmentParams`
// publishes render-only params without history, without changing the dirty flag and — crucially
// for slider drags — without replacing the document object on every pointer frame; and
// `setAdjustmentParams` commits the whole gesture once, from the params before the preview to
// the released value. Undo therefore restores the render from before the drag, never every
// intermediate pointer position.

import { createStore } from 'zustand/vanilla';
import { defaultExtendedAdjustment, readExtendedAdjustment } from '../../core/adjustments/extended';
import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
  type CurvePoint,
  type CurvesParams,
  type ExposureParams,
  type HslParams,
  type HslRange,
  type HslRangeName,
  type LevelsChannel,
  type LevelsParams,
} from '../../core/adjustments/types';
import { createId, findLayer, setActiveLayer, updateLayer } from '../../core/document/ops';
import { insertAt, parentOf } from '../../core/document/tree';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  Document,
  LayerId,
} from '../../core/document/types';
import type { Command } from '../../core/history/history';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';
import { commitStructure, refuse } from './layers';

type AdjustmentType = AdjustmentParams['type'];

/** Names used for new adjustment layers and panel headings, in menu order. */
export const ADJUSTMENT_LAYER_NAMES: Readonly<Record<AdjustmentParams['type'], string>> = {
  hsl: 'HSL',
  curves: 'Curves',
  levels: 'Levels',
  exposure: 'Exposure',
  contrast: 'Contrast',
  highlights: 'Highlights',
  shadows: 'Shadows',
  lux: 'Lux',
  warmth: 'Warmth',
  tint: 'Tint',
  splitTone: 'Split Tone',
  fade: 'Fade',
  vignette: 'Vignette',
};

export const ADJUSTMENT_TYPES = Object.keys(ADJUSTMENT_LAYER_NAMES) as readonly AdjustmentType[];

/** The parameter object of any adjustment layer (without its type tag). */
export type AdjustmentParameterValues = AdjustmentParams['params'];

function activeDoc(store: AppStore): [string, Document] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry.doc] : null;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameValue(value, b[index]))
    );
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(bRecord, key) && sameValue(aRecord[key], bRecord[key]),
    )
  );
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isHslRange(value: unknown): value is HslRange {
  const range = value as HslRange | undefined;
  return (
    inRange(range?.hue, -180, 180) &&
    inRange(range?.saturation, -100, 100) &&
    inRange(range?.lightness, -100, 100)
  );
}

const HSL_RANGE_NAMES: readonly HslRangeName[] = [
  'reds',
  'yellows',
  'greens',
  'cyans',
  'blues',
  'magentas',
];

function isHslParams(value: AdjustmentParameterValues): value is HslParams {
  const params = value as Partial<HslParams>;
  return (
    isHslRange(params.master) &&
    params.ranges !== undefined &&
    HSL_RANGE_NAMES.every((name) => isHslRange(params.ranges?.[name]))
  );
}

function isCurve(points: unknown): points is CurvePoint[] {
  if (!Array.isArray(points) || points.length < 2 || points.length > 16) return false;
  let previousX = -1;
  for (const point of points) {
    const candidate = point as CurvePoint | undefined;
    if (!inRange(candidate?.x, 0, 255) || !inRange(candidate?.y, 0, 255)) return false;
    if (candidate.x <= previousX) return false;
    previousX = candidate.x;
  }
  return true;
}

function isCurvesParams(value: AdjustmentParameterValues): value is CurvesParams {
  const params = value as Partial<CurvesParams>;
  return isCurve(params.rgb) && isCurve(params.r) && isCurve(params.g) && isCurve(params.b);
}

function isLevelsChannel(value: unknown): value is LevelsChannel {
  const channel = value as LevelsChannel | undefined;
  return (
    inRange(channel?.inBlack, 0, 255) &&
    inRange(channel?.inWhite, 0, 255) &&
    inRange(channel?.gamma, 0.1, 9.99) &&
    inRange(channel?.outBlack, 0, 255) &&
    inRange(channel?.outWhite, 0, 255)
  );
}

function isLevelsParams(value: AdjustmentParameterValues): value is LevelsParams {
  const params = value as Partial<LevelsParams>;
  return (
    isLevelsChannel(params.rgb) &&
    isLevelsChannel(params.r) &&
    isLevelsChannel(params.g) &&
    isLevelsChannel(params.b)
  );
}

function isExposureParams(value: AdjustmentParameterValues): value is ExposureParams {
  const params = value as Partial<ExposureParams>;
  return (
    inRange(params.exposure, -20, 20) &&
    inRange(params.offset, -0.5, 0.5) &&
    inRange(params.gamma, 0.01, 9.99)
  );
}

/** Validates that `params` belongs to `type`, then returns a typed deep copy. */
function typedAdjustment(
  type: AdjustmentParams['type'],
  params: AdjustmentParameterValues,
): AdjustmentParams {
  switch (type) {
    case 'hsl':
      if (!isHslParams(params)) throw new TypeError('Params do not describe an HSL adjustment');
      return { type, params: clone(params) };
    case 'curves':
      if (!isCurvesParams(params)) {
        throw new TypeError('Params do not describe a Curves adjustment');
      }
      return { type, params: clone(params) };
    case 'levels':
      if (!isLevelsParams(params)) {
        throw new TypeError('Params do not describe a Levels adjustment');
      }
      return { type, params: clone(params) };
    case 'exposure':
      if (!isExposureParams(params)) {
        throw new TypeError('Params do not describe an Exposure adjustment');
      }
      return { type, params: clone(params) };
    default:
      return readExtendedAdjustment(type, (key, min, max) => {
        const value: unknown =
          params && Object.hasOwn(params, key)
            ? (params as unknown as Record<string, unknown>)[key]
            : undefined;
        if (!inRange(value, min, max)) {
          throw new TypeError(`Invalid ${type} adjustment ${key}: expected ${min}..${max}`);
        }
        return value;
      });
  }
}

function defaultAdjustment(type: AdjustmentType): AdjustmentParams {
  switch (type) {
    case 'hsl':
      return { type, params: defaultHslParams() };
    case 'curves':
      return { type, params: defaultCurvesParams() };
    case 'levels':
      return { type, params: defaultLevelsParams() };
    case 'exposure':
      return { type, params: defaultExposureParams() };
    default:
      return defaultExtendedAdjustment(type);
  }
}

/** Where a new adjustment layer goes: directly above the active layer, else top of the root. */
function slotAbove(doc: Document, id: LayerId | null): { parentId: LayerId | null; index: number } {
  if (id !== null) {
    const parent = parentOf(doc.layers, id);
    if (parent !== undefined) {
      const siblings = parent === null ? doc.layers : parent.children;
      return {
        parentId: parent?.id ?? null,
        index: siblings.findIndex((layer) => layer.id === id) + 1,
      };
    }
  }
  return { parentId: null, index: doc.layers.length };
}

/**
 * Layer > New Adjustment Layer: adds an identity adjustment layer directly above the active
 * layer, selects it and names it after its type (`HSL`, `Curves`, ...). One undoable step.
 */
export function addAdjustmentLayer(type: AdjustmentType, store: AppStore = getAppStore()): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const doc = active[1];
  const layer: AdjustmentLayer = {
    id: createId(),
    kind: 'adjustment',
    name: ADJUSTMENT_LAYER_NAMES[type],
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    adjustment: defaultAdjustment(type),
  };
  const { parentId, index } = slotAbove(doc, doc.activeLayerId);
  const after = setActiveLayer(insertAt(doc, layer, parentId, index), layer.id);
  return commitStructure(store, 'New Adjustment Layer', doc, after, {});
}

function requireAdjustmentLayer(doc: Document, layerId: LayerId): AdjustmentLayer {
  const layer = findLayer(doc.layers, layerId);
  if (!layer) throw new Error(`Layer not found: ${layerId}`);
  if (layer.kind !== 'adjustment') throw new Error(`Layer is not an adjustment layer: ${layerId}`);
  return layer;
}

interface AdjustmentPreview {
  docId: string;
  layerId: LayerId;
  type: AdjustmentParams['type'];
  /** Params before the gesture, deep-copied. */
  original: AdjustmentParameterValues;
  /** Params currently shown by the renderer, deep-copied. */
  current: AdjustmentParameterValues;
}

interface PreviewIdentity {
  readonly docId: string;
  readonly layerId: LayerId;
}

/** The render-only parameter override of a live adjustment control gesture. */
export type LiveAdjustmentPreview = PreviewIdentity & Readonly<AdjustmentParams>;

interface AdjustmentPreviewState {
  readonly preview: LiveAdjustmentPreview | null;
}

/**
 * High-frequency preview side channel. Unlike the document store, only the adjustment controls
 * for the layer and the canvas controller subscribe here, so a pointer move does not reconcile
 * the Layers panel, status bar and menu-independent workspace in React development mode.
 */
export const adjustmentPreviewStore = createStore<AdjustmentPreviewState>(() => ({
  preview: null,
}));

const previews = new WeakMap<AppStore, AdjustmentPreview>();
const watchedStores = new WeakSet<AppStore>();

function livePreview(preview: AdjustmentPreview): LiveAdjustmentPreview {
  return {
    docId: preview.docId,
    layerId: preview.layerId,
    type: preview.type,
    params: clone(preview.current),
  } as LiveAdjustmentPreview;
}

function clearPublishedPreview(preview: PreviewIdentity): void {
  const current = adjustmentPreviewStore.getState().preview;
  if (current?.docId === preview.docId && current.layerId === preview.layerId) {
    adjustmentPreviewStore.setState({ preview: null });
  }
}

function dropPreview(store: AppStore, preview: AdjustmentPreview): void {
  previews.delete(store);
  clearPublishedPreview(preview);
}

/**
 * A preview is render state, not document state. Switching away from its document or replacing
 * its document entry while it is active (an edit, undo/redo, selection change or close) cancels
 * it instead of letting stale params leak into a document that no longer represents the start.
 */
function watchPreviewCancellation(store: AppStore): void {
  if (watchedStores.has(store)) return;
  watchedStores.add(store);
  store.subscribe((state, previous) => {
    const preview = previews.get(store);
    if (!preview) return;
    if (
      state.activeDocumentId !== preview.docId ||
      state.documents[preview.docId] !== previous.documents[preview.docId]
    ) {
      dropPreview(store, preview);
    }
  });
}

/** The current preview for this layer, dropped when its layer or adjustment type vanished. */
function currentPreview(
  store: AppStore,
  docId: string,
  doc: Document,
  layerId: LayerId,
): AdjustmentPreview | null {
  const preview = previews.get(store);
  if (!preview) return null;
  const layer = findLayer(doc.layers, layerId);
  const valid =
    preview.docId === docId &&
    preview.layerId === layerId &&
    layer?.kind === 'adjustment' &&
    layer.adjustment.type === preview.type;
  if (!valid) dropPreview(store, preview);
  return valid ? preview : null;
}

/**
 * Shows `params` on an adjustment layer during a control gesture. This mutates neither history,
 * the dirty flag nor the document object; it publishes a render-only override that the canvas
 * applies while compositing. The following `setAdjustmentParams` call records one step for the
 * gesture. Refused on a locked layer. Throws when the params do not match the layer's type.
 */
export function previewAdjustmentParams(
  layerId: LayerId,
  params: AdjustmentParameterValues,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const layer = requireAdjustmentLayer(doc, layerId);
  if (layer.locked) return refuse('LAYER LOCKED');
  const adjustment = typedAdjustment(layer.adjustment.type, params);
  let preview = currentPreview(store, docId, doc, layerId);
  const visible = preview?.current ?? layer.adjustment.params;
  if (sameValue(visible, adjustment.params)) return false;
  if (!preview) {
    preview = {
      docId,
      layerId,
      type: layer.adjustment.type,
      original: clone(layer.adjustment.params),
      current: clone(layer.adjustment.params),
    };
  }
  preview.current = clone(adjustment.params);
  previews.set(store, preview);
  watchPreviewCancellation(store);
  adjustmentPreviewStore.setState({ preview: livePreview(preview) });
  return true;
}

/**
 * Commits adjustment params as one undoable step (undo label `Adjustment`). When a live preview
 * preceded the call, the step reverts to the params captured before that preview; intermediate
 * drag values never enter history. A release at the original value records nothing and leaves
 * the document's dirty flag untouched.
 */
export function setAdjustmentParams(
  layerId: LayerId,
  params: AdjustmentParameterValues,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeDoc(store);
  if (!active) return false;
  const [docId, doc] = active;
  const layer = requireAdjustmentLayer(doc, layerId);
  if (layer.locked) return refuse('LAYER LOCKED');
  const type = layer.adjustment.type;
  const afterAdjustment = typedAdjustment(type, params);
  const preview = currentPreview(store, docId, doc, layerId);
  if (preview) dropPreview(store, preview);
  const original = preview?.original ?? clone(layer.adjustment.params);
  const beforeAdjustment = typedAdjustment(type, original);

  if (sameValue(beforeAdjustment.params, afterAdjustment.params)) {
    return false;
  }

  const command: Command = {
    label: 'Adjustment',
    bytes: 0,
    apply: (current) => updateLayer(current, layerId, { adjustment: clone(afterAdjustment) }),
    revert: (current) => updateLayer(current, layerId, { adjustment: clone(beforeAdjustment) }),
  };
  return commit(command, store);
}
