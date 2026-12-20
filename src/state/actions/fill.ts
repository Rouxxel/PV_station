// Edit > Fill and Edit > Stroke (PRD §2.6) on the active document's paint target.

//

// - Target: the active layer's pixels or its mask, as for painting (`resolveTarget` in

//   `paint.ts`): locked, hidden or non-pixel layers refuse (the action returns false and changes

//   nothing). Mask targets get the colour's luminance (grey levels).

// - Coverage: Fill uses the selection's coverage, or the whole target without a selection;

//   Stroke requires a selection and uses the stroke band from `strokeCoverage` (morphology).

//   Document-space coverage is cut out in the target's own pixels (`selectionClip`).

// - Maths: `fillBlockReference` (src/core/fill/fillReference.ts). Only the coverage bounds are

//   processed; pixels with coverage 0 keep their exact bytes.

// - Engine: the app registers a GPU fill (`setFillEngine`, the renderer's fill pass) at startup;

//   without one, or when it cannot run (no WebGL2), the CPU reference fills instead.

// - History: one `Fill` or `Stroke` pixel command (dirty rect = coverage bounds). A fill that

//   changes no pixel records nothing.

// - Quick Mask: while it is on, Fill and the Gradient paint the Quick Mask buffer instead of a

//   layer (PRD §2.6): grey levels (the colour's luminance) over the whole buffer, no selection

//   clip, one `Fill`/`Gradient` step recorded by `commitQuickMaskStroke` (`marksDirty: false`).

//   Stroke and the Paint Bucket (`fillRegion`) stay disabled in Quick Mask (`canStroke` false,

//   the actions return false): a selection-shaped band or a flood region of the layer pixels

//   would not be what the user sees while editing the selection as a mask.

// - Gradient (the Gradient tool): `applyGradient` runs the same pipeline with a gradient source
//   (`src/core/fill/gradient.ts`): coverage = the selection (or the whole target), one `Gradient`
//   step. Its points arrive in document px and are moved into the target's pixels (layer
//   offset) before the engine runs; the block origin goes with them.

import { findLayer } from '../../core/document/ops';

import type { BlendMode, Document, Rect, Selection } from '../../core/document/types';

import { parseHex } from '../../core/color/convert';

import {
  clampStrokeWidth,
  coverageBounds,
  extractBlock,
  fillBlockReference,
  pasteBlock,
  strokeCoverage,
  type FillBlock,
  type FillRgb,
  type SolidFill,
  type StrokeLocation,
} from '../../core/fill/fillReference';

import {
  gradientBlockReference,
  gradientStops,
  isGradientFill,
  type BlockFill,
  type GradientColors,
  type GradientPoint,
  type GradientShape,
} from '../../core/fill/gradient';

import { getAppStore, type AppState, type AppStore, type Colors } from '../store';

import { commitPixelCommand } from './history';

import { getPaintTarget } from './masks';

import { resolveTarget, selectionClip } from './paint';

import {
  activeSelection,
  commitQuickMaskStroke,
  isQuickMask,
  isQuickMaskState,
  quickMaskAlpha,
} from './selection';

export type { StrokeLocation } from '../../core/fill/fillReference';

/** Fill contents offered by Edit > Fill. `color` uses `FillOptions.color`. */

export type FillContents = 'foreground' | 'background' | 'color' | 'black' | 'white' | 'grey';

export interface FillOptions {
  contents: FillContents;

  /** `#rrggbb`, used when `contents` is `color`. */

  color?: string;

  /** 0–1. */

  opacity: number;

  blendMode: BlendMode;
}

/** Options of the Gradient tool's `applyGradient`. */
export interface GradientOptions {
  shape: GradientShape;
  colors: GradientColors;
  reverse: boolean;
  /** Document px (fractional). */
  start: GradientPoint;
  end: GradientPoint;
  /** 0–1. */
  opacity: number;
  blendMode: BlendMode;
}

export interface StrokeOptions {
  /** 1–250 px (rounded and clamped). */

  width: number;

  location: StrokeLocation;

  /** `#rrggbb`. */

  color: string;

  /** 0–1. */

  opacity: number;

  blendMode: BlendMode;
}

/**

 * Fills a block (GPU or another engine). Returns the filled block, or null when it cannot run

 * (the CPU reference is used instead).

 */

export type FillEngine = (
  block: FillBlock,

  coverage: Uint8Array | null,

  fill: BlockFill,
) => Uint8Array | Uint8ClampedArray | null;

let engine: FillEngine | null = null;

/** Registers the fill engine used by default; returns a function that unregisters it. */

export function setFillEngine(next: FillEngine | null): () => void {
  engine = next;

  return () => {
    if (engine === next) engine = null;
  };
}

const FIXED: Record<'black' | 'white' | 'grey', FillRgb> = {
  black: [0, 0, 0],

  white: [255, 255, 255],

  grey: [128, 128, 128],
};

function hexRgb(hex: string | undefined): FillRgb | null {
  const rgb = hex === undefined ? null : parseHex(hex);

  return rgb ? [rgb.r, rgb.g, rgb.b] : null;
}

/** The colour a Fill with `contents` uses, or null for an invalid custom colour. */

export function fillContentsColor(
  contents: FillContents,

  colors: Colors,

  custom?: string,
): FillRgb | null {
  switch (contents) {
    case 'foreground':
      return hexRgb(colors.fg);

    case 'background':
      return hexRgb(colors.bg);

    case 'color':
      return hexRgb(custom);

    default:
      return FIXED[contents];
  }
}

function activeDoc(state: AppState): [string, Document] | null {
  const id = state.activeDocumentId;

  const entry = id === null ? undefined : state.documents[id];

  return id === null || !entry ? null : [id, entry.doc];
}

/**
 * Whether Edit > Fill can run: an active document whose paint target accepts pixels, or one in
 * Quick Mask (the fill paints the Quick Mask buffer).
 */

export function canFill(state: AppState): boolean {
  const active = activeDoc(state);

  if (!active) return false;

  if (isQuickMaskState(state)) return true;

  const [id, doc] = active;

  return resolveTarget(doc, getPaintTarget(id, doc)) !== null;
}

/** Whether Edit > Stroke can run: as Fill, plus an active selection; never in Quick Mask. */

export function canStroke(state: AppState): boolean {
  const active = activeDoc(state);

  return (
    active !== null &&
    !isQuickMaskState(state) &&
    activeSelection(active[1]) !== null &&
    canFill(state)
  );
}

/** True when the active layer is locked (the reason Fill/Stroke refuse). */

export function activeLayerLocked(state: AppState): boolean {
  const active = activeDoc(state);

  if (!active) return false;

  const doc = active[1];

  const layer = doc.activeLayerId === null ? null : findLayer(doc.layers, doc.activeLayerId);

  return layer?.locked === true;
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;

  return true;
}

/** Restores the original bytes of every pixel with coverage 0 (engines may round them). */

function keepUncovered(
  result: Uint8Array | Uint8ClampedArray,

  block: FillBlock,

  coverage: Uint8Array | null,
): void {
  if (!coverage) return;

  const { channels, pixels } = block;

  for (let i = 0; i < coverage.length; i++) {
    if (coverage[i] !== 0) continue;

    for (let c = 0; c < channels; c++) result[i * channels + c] = pixels[i * channels + c]!;
  }
}

/**
 * `fill` placed on a block at `rect` of a target at (`offsetX`, `offsetY`) in the document:
 * gradient points move from document px into target px and carry the block origin.
 */
function placeFill(fill: BlockFill, offsetX: number, offsetY: number, rect: Rect): BlockFill {
  if (!isGradientFill(fill)) return fill;
  const { start, end } = fill.gradient;
  return {
    ...fill,
    gradient: {
      ...fill.gradient,
      start: { x: start.x - offsetX, y: start.y - offsetY },
      end: { x: end.x - offsetX, y: end.y - offsetY },
    },
    origin: { x: rect.x, y: rect.y },
  };
}

/** The CPU reference for any block fill. */
export function blockFillReference(
  block: FillBlock,
  coverage: Uint8Array | null,
  fill: BlockFill,
): Uint8Array | Uint8ClampedArray {
  return isGradientFill(fill)
    ? gradientBlockReference(block, coverage, fill)
    : fillBlockReference(block, coverage, fill);
}

/** Runs `fill` on `block` with `fillEngine`, falling back to the CPU reference. */
function runFill(
  block: FillBlock,
  coverage: Uint8Array | null,
  fill: BlockFill,
  fillEngine: FillEngine | null,
): Uint8Array | Uint8ClampedArray {
  let filled: Uint8Array | Uint8ClampedArray | null = null;
  if (fillEngine) {
    try {
      filled = fillEngine(block, coverage, fill);
    } catch (error) {
      console.error(error);
      filled = null;
    }
  }
  if (filled && filled.length === block.pixels.length) {
    keepUncovered(filled, block, coverage);
    return filled;
  }
  return blockFillReference(block, coverage, fill);
}

/**
 * Quick Mask: fills the whole Quick Mask buffer (grey levels, no selection clip) with
 * `docFill` and records one clean step labelled `label`. Resolves to false outside Quick Mask
 * or when no value would change.
 */
async function fillQuickMask(
  label: string,
  docFill: BlockFill,
  store: AppStore,
  fillEngine: FillEngine | null,
): Promise<boolean> {
  const active = activeDoc(store.getState());
  const before = quickMaskAlpha(store);
  if (!active || !before) return false;
  const { width, height } = active[1];
  const rect = { x: 0, y: 0, width, height };
  const block: FillBlock = { pixels: before.slice(), width, height, channels: 1 };
  const filled = runFill(block, null, placeFill(docFill, 0, 0, rect), fillEngine);
  if (sameBytes(filled, before)) return false;
  const after = filled instanceof Uint8Array ? filled : new Uint8Array(filled);
  return commitQuickMaskStroke(label, rect, before, after, store);
}

/**
 * Fills the active target through document-sized `coverage` (null = the whole target) and
 * records one pixel command labelled `label`. Gradient points in `docFill` are document px.
 * Resolves to false when nothing was recorded.
 */
async function fillTarget(
  label: string,

  coverage: Uint8Array | null,

  docFill: BlockFill,

  store: AppStore,

  fillEngine: FillEngine | null,
): Promise<boolean> {
  if (isQuickMask(store)) return false;

  const state = store.getState();

  const active = activeDoc(state);

  if (!active) return false;

  const [id, doc] = active;

  const target = resolveTarget(doc, getPaintTarget(id, doc));

  if (!target) return false;

  const { width, height, channels, bufferId } = target;

  const before = state.bufferStore.get(bufferId);

  if (!before || before.length !== width * height * channels) return false;

  let clip: Uint8Array | null = null;

  let rect = { x: 0, y: 0, width, height };

  if (coverage) {
    const selection: Selection = {
      width: doc.width,

      height: doc.height,

      alpha: coverage,

      bounds: { x: 0, y: 0, width: doc.width, height: doc.height },
    };

    clip = selectionClip(selection, target);

    const bounds = coverageBounds(clip, width, height);

    if (!bounds) return false;

    rect = bounds;
  }

  if (rect.width === 0 || rect.height === 0) return false;

  const block: FillBlock = {
    pixels: extractBlock(before, width, channels, rect),

    width: rect.width,

    height: rect.height,

    channels,
  };

  const blockCoverage = clip ? extractBlock(clip, width, 1, rect) : null;

  const fill = placeFill(docFill, target.offsetX, target.offsetY, rect);

  const filled = runFill(block, blockCoverage, fill, fillEngine);

  if (sameBytes(filled, block.pixels)) return false;

  const after = pasteBlock(before, width, channels, rect, filled);

  return commitPixelCommand(
    { label, bufferId, rect, before, after, layout: { width, channels } },

    store,
  );
}

/**

 * Edit > Fill: fills the selection (or the whole layer/mask without one) with the chosen

 * contents, opacity and blend mode as one `Fill` step; in Quick Mask it fills the whole Quick

 * Mask buffer with the colour's luminance instead. Resolves to false (changing nothing) when

 * the target refuses, the colour is invalid or no pixel would change.

 */

export async function fillSelection(
  options: FillOptions,

  store: AppStore = getAppStore(),

  fillEngine: FillEngine | null = engine,
): Promise<boolean> {
  const state = store.getState();

  const active = activeDoc(state);

  if (!active) return false;

  const color = fillContentsColor(options.contents, state.colors, options.color);

  if (!color) return false;

  const solid: SolidFill = { color, opacity: options.opacity, blendMode: options.blendMode };

  if (isQuickMask(store)) return fillQuickMask('Fill', solid, store, fillEngine);

  const selection = activeSelection(active[1]);

  return fillTarget(
    'Fill',

    selection?.alpha ?? null,

    solid,

    store,

    fillEngine,
  );
}

/**

 * Edit > Stroke: paints a `width`-px band inside, centred on or outside the selection edge as one

 * `Stroke` step. Resolves to false without a selection, on a refusing target, an invalid colour

 * or when no pixel would change.

 */

export async function strokeSelection(
  options: StrokeOptions,

  store: AppStore = getAppStore(),

  fillEngine: FillEngine | null = engine,
): Promise<boolean> {
  const state = store.getState();

  const active = activeDoc(state);

  if (!active) return false;

  const doc = active[1];

  const selection = activeSelection(doc);

  const color = hexRgb(options.color);

  if (!selection || !color) return false;

  const coverage = strokeCoverage(
    selection.alpha,

    doc.width,

    doc.height,

    clampStrokeWidth(options.width),

    options.location,
  );

  return fillTarget(
    'Stroke',

    coverage,

    { color, opacity: options.opacity, blendMode: options.blendMode },

    store,

    fillEngine,
  );
}

/** Document-sized coverage `a` × `b` (both 0–255), rounded. */
export function multiplyCoverage(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = Math.round((a[i]! * (b[i] ?? 0)) / 255);
  return out;
}

/**
 * Fills the active target through a document-sized `coverage` mask (e.g. the Paint Bucket's
 * flood-fill region), multiplied by the active selection's coverage when there is one, as one
 * pixel step labelled `label`. Same target, engine and refusal rules as Edit > Fill; resolves to
 * false when nothing was recorded.
 */
export async function fillRegion(
  label: string,
  coverage: Uint8Array,
  fill: SolidFill,
  store: AppStore = getAppStore(),
  fillEngine: FillEngine | null = engine,
): Promise<boolean> {
  const active = activeDoc(store.getState());
  if (!active) return false;
  const doc = active[1];
  if (coverage.length !== doc.width * doc.height) return false;
  const selection = activeSelection(doc);
  const region = selection ? multiplyCoverage(coverage, selection.alpha) : coverage;
  return fillTarget(label, region, fill, store, fillEngine);
}

/**
 * The Gradient tool: fills the selection (or the whole layer/mask without one) with a linear or
 * radial gradient from the foreground colour to the background colour or to transparent, as
 * one `Gradient` step; in Quick Mask it paints the whole Quick Mask buffer with the gradient's
 * luminance instead. Resolves to false (changing nothing) on a refusing target, for invalid
 * colours or when no pixel would change.
 */
export async function applyGradient(
  options: GradientOptions,
  store: AppStore = getAppStore(),
  fillEngine: FillEngine | null = engine,
): Promise<boolean> {
  const state = store.getState();
  const active = activeDoc(state);
  if (!active) return false;
  const fg = hexRgb(state.colors.fg);
  const bg = hexRgb(state.colors.bg);
  if (!fg || !bg) return false;
  const [from, to] = gradientStops(fg, bg, options.colors, options.reverse);
  const fill: BlockFill = {
    gradient: { shape: options.shape, start: options.start, end: options.end, from, to },
    opacity: options.opacity,
    blendMode: options.blendMode,
  };
  if (isQuickMask(store)) return fillQuickMask('Gradient', fill, store, fillEngine);
  const selection = activeSelection(active[1]);
  return fillTarget('Gradient', selection?.alpha ?? null, fill, store, fillEngine);
}
