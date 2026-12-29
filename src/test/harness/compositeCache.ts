// Per-level composite-cache probes for e2e/gpu/composite-cache.spec.ts. One scripted sequence
// of edits (parameter changes, reorders and real paint strokes, alternating) runs twice in the
// page — once with the cache on, once with it off — and the composite bytes of every step are
// compared. A second probe simulates a live drag on one adjustment layer and reports the
// instrumented counters per frame. Everything takes and returns plain data for page.evaluate.

import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../../core/adjustments/types.ts';
import { defaultExtendedAdjustment } from '../../core/adjustments/extended.ts';
import { EXTENDED_ADJUSTMENT_CASES } from '../fixtures/adjustments/extendedCases.ts';
import { defaultBrushParams, type Dab } from '../../core/brush/dabs.ts';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  Document,
  Layer,
  PixelLayer,
} from '../../core/document/types.ts';
import { createViewport } from '../../core/geometry/viewport.ts';
import { Renderer, type RendererStats } from '../../render/renderer.ts';
import {
  buffersOf,
  documentOf,
  groupLayer,
  pixelLayer,
  solidRgba,
  type Rgba8,
} from '../fixtures/compositing/builders.ts';

const WIDTH = 24;
const HEIGHT = 18;

type Buffers = Map<string, Uint8ClampedArray | Uint8Array>;

/** Small deterministic PRNG (LCG) so both runs of the sequence edit identically. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function noise(width: number, height: number, seed: number): Uint8ClampedArray {
  const next = random(seed);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = Math.floor(next() * 256);
    pixels[i + 1] = Math.floor(next() * 256);
    pixels[i + 2] = Math.floor(next() * 256);
    pixels[i + 3] = next() < 0.2 ? 255 : 128 + Math.floor(next() * 128);
  }
  return pixels;
}

function adjustment(
  id: string,
  params: AdjustmentLayer['adjustment'],
  overrides: Partial<Omit<AdjustmentLayer, 'kind' | 'id' | 'adjustment'>> = {},
): AdjustmentLayer {
  return {
    kind: 'adjustment',
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    adjustment: params,
    ...overrides,
  };
}

function hsl(hue: number): AdjustmentLayer['adjustment'] {
  const params = defaultHslParams();
  params.master = { hue, saturation: 25, lightness: -5 };
  params.ranges.reds = { hue: hue / 2, saturation: 15, lightness: 0 };
  return { type: 'hsl', params };
}

function exposure(value: number): AdjustmentLayer['adjustment'] {
  return { type: 'exposure', params: { exposure: value, offset: 0.01, gamma: 1.05 } };
}

const SOLID: Rgba8 = [40, 120, 200, 255];

interface Stack {
  layers: Layer[];
  buffers: Buffers;
}

function baseStack(): Stack {
  const layers: Layer[] = [
    pixelLayer('base', { width: WIDTH, height: HEIGHT }),
    pixelLayer('mid', {
      width: WIDTH,
      height: HEIGHT,
      blendMode: 'multiply',
      opacity: 0.8,
      mask: { buffer: 'mid-mask', enabled: true },
    }),
    adjustment('adj-hsl', hsl(10)),
    pixelLayer('top', { width: WIDTH, height: HEIGHT, blendMode: 'screen', opacity: 0.9 }),
    adjustment('adj-exposure', exposure(0.4), { opacity: 0.85 }),
  ];
  const mask = new Uint8Array(WIDTH * HEIGHT);
  for (let i = 0; i < mask.length; i++) mask[i] = (i * 7) % 256;
  const buffers: Buffers = buffersOf({
    'base-pixels': noise(WIDTH, HEIGHT, 0xc001),
    'mid-pixels': noise(WIDTH, HEIGHT, 0xc002),
    'mid-mask': mask,
    'top-pixels': solidRgba(WIDTH, HEIGHT, SOLID),
  });
  return { layers, buffers };
}

/**
 * A compact stack that exercises every spatially local compositing path a stroke preview can
 * cross: masks, mixed blend modes, a clipping chain, a translucent Pass Through group and an
 * adjustment above the painted bottom layer.
 */
function strokePreviewStack(): Stack {
  const mask = (seed: number): Uint8Array => {
    const values = new Uint8Array(WIDTH * HEIGHT);
    for (let i = 0; i < values.length; i++) values[i] = (seed + i * 11) % 256;
    return values;
  };
  const layers: Layer[] = [
    // The stroke target is offset and reused higher in the stack at another offset: the dirty
    // rectangle test then covers coordinate translation and unioning every use, not only 0,0.
    pixelLayer('base', { width: WIDTH, height: HEIGHT, offsetX: 2, offsetY: 1 }),
    pixelLayer('clip-base', {
      width: WIDTH,
      height: HEIGHT,
      opacity: 0.9,
      mask: { buffer: 'clip-base-mask', enabled: true },
    }),
    pixelLayer('clipped', {
      width: WIDTH,
      height: HEIGHT,
      clipped: true,
      blendMode: 'screen',
      opacity: 0.8,
    }),
    {
      ...groupLayer('pass', [
        pixelLayer('inner', {
          width: WIDTH,
          height: HEIGHT,
          blendMode: 'multiply',
          opacity: 0.75,
          mask: { buffer: 'inner-mask', enabled: true },
        }),
        adjustment('inner-hsl', hsl(-30), { opacity: 0.9 }),
      ]),
      opacity: 0.85,
    },
    pixelLayer('base-echo', {
      width: WIDTH,
      height: HEIGHT,
      buffer: 'base-pixels',
      offsetX: -3,
      offsetY: 2,
      blendMode: 'overlay',
      opacity: 0.6,
    }),
    adjustment('top-exposure', exposure(0.35), {
      opacity: 0.85,
      mask: { buffer: 'exposure-mask', enabled: true },
    }),
    adjustment('top-vignette', { type: 'vignette', params: { amount: 82 } }),
    pixelLayer('top', {
      width: WIDTH,
      height: HEIGHT,
      blendMode: 'exclusion',
      opacity: 0.9,
    }),
  ];
  const buffers: Buffers = buffersOf({
    'base-pixels': noise(WIDTH, HEIGHT, 0xd101),
    'clip-base-pixels': noise(WIDTH, HEIGHT, 0xd102),
    'clip-base-mask': mask(17),
    'clipped-pixels': noise(WIDTH, HEIGHT, 0xd103),
    'inner-pixels': noise(WIDTH, HEIGHT, 0xd104),
    'inner-mask': mask(71),
    'exposure-mask': mask(131),
    'top-pixels': noise(WIDTH, HEIGHT, 0xd105),
  });
  return { layers, buffers };
}

/** Ops are pure descriptions so the cached and the uncached run replay the exact same edits. */
type Op =
  | { kind: 'hsl'; hue: number }
  | { kind: 'exposure'; value: number }
  | { kind: 'reorder'; from: number; to: number }
  | { kind: 'stroke'; layer: 'base' | 'mid'; x: number; y: number };

function script(): Op[] {
  const next = random(0xcafe);
  const ops: Op[] = [];
  for (let i = 0; i < 50; i++) {
    // The first two ops edit the same adjustment twice in a row, so the second one is a
    // guaranteed cache hit (the byte-identity check must cover the hit path, not only misses).
    if (i < 2) {
      ops.push({ kind: 'hsl', hue: Math.floor(next() * 360) - 180 });
      continue;
    }
    // Then alternate the three edit kinds; every fourth op is a stroke on a pixel layer.
    const pick = i % 4;
    if (pick === 0) {
      ops.push({ kind: 'hsl', hue: Math.floor(next() * 360) - 180 });
    } else if (pick === 1) {
      ops.push({
        kind: 'stroke',
        layer: next() < 0.5 ? 'base' : 'mid',
        x: next() * 20,
        y: next() * 14,
      });
    } else if (pick === 2) {
      const from = Math.floor(next() * 4);
      ops.push({ kind: 'reorder', from, to: from + 1 });
    } else {
      ops.push({ kind: 'exposure', value: Math.round((next() * 4 - 2) * 100) / 100 });
    }
  }
  return ops;
}

function replaceLayer(layers: readonly Layer[], id: string, layer: Layer): Layer[] {
  return layers.map((existing) => (existing.id === id ? layer : existing));
}

/** Immutable parameter update, like the app applies during a slider drag. */
function withParams(
  layer: AdjustmentLayer,
  params: AdjustmentLayer['adjustment'],
): AdjustmentLayer {
  return { ...layer, adjustment: params };
}

function swap(layers: readonly Layer[], from: number, to: number): Layer[] {
  const next = [...layers];
  const a = next[from];
  const b = next[to];
  if (!a || !b) return next;
  next[from] = b;
  next[to] = a;
  return next;
}

/** Applies the stroke readback to a copy of the buffer array, like the commit path does. */
function commitStroke(
  buffers: Buffers,
  layer: PixelLayer,
  readback: {
    rect: { x: number; y: number; width: number; height: number };
    pixels: Uint8ClampedArray | Uint8Array;
  },
): void {
  const current = buffers.get(layer.buffer);
  if (!(current instanceof Uint8ClampedArray)) throw new Error(`No pixel buffer ${layer.buffer}`);
  const copy = new Uint8ClampedArray(current);
  const { rect, pixels } = readback;
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const target = ((rect.y + y) * layer.width + rect.x + x) * 4;
      const source = (y * rect.width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        copy[target + channel] = pixels[source + channel] ?? 0;
      }
    }
  }
  buffers.set(layer.buffer, copy);
}

/**
 * Replays the script on one renderer and returns the composite bytes of the initial composite
 * and after every op. `setDocument` + `readComposite` mirrors what the app does per edit.
 */
function runScript(compositeCache: boolean): { frames: number[][]; stats: RendererStats } {
  const r = new Renderer({ passes: [], compositeCache });
  r.attach(document.createElement('canvas'));
  try {
    const { buffers } = baseStack();
    let layers = baseStack().layers;
    const frames: number[][] = [];
    const snap = (): void => {
      const doc: Document = documentOf(WIDTH, HEIGHT, layers);
      r.setDocument(doc, buffers);
      frames.push(Array.from(r.readComposite()));
    };
    snap();
    for (const op of script()) {
      if (op.kind === 'hsl') {
        const target = layers.find((layer) => layer.id === 'adj-hsl') as AdjustmentLayer;
        layers = replaceLayer(layers, 'adj-hsl', withParams(target, hsl(op.hue)));
      } else if (op.kind === 'exposure') {
        const target = layers.find((layer) => layer.id === 'adj-exposure') as AdjustmentLayer;
        layers = replaceLayer(layers, 'adj-exposure', withParams(target, exposure(op.value)));
      } else if (op.kind === 'reorder') {
        layers = swap(layers, op.from, op.to);
      } else {
        const layer = layers.find((candidate) => candidate.id === op.layer) as PixelLayer;
        const params = {
          ...defaultBrushParams(),
          size: 5,
          color: [250, 40, 40] as readonly [number, number, number],
        };
        const doc = documentOf(WIDTH, HEIGHT, layers);
        r.setDocument(doc, buffers);
        if (!r.beginStroke(layer.buffer, params)) throw new Error('beginStroke failed');
        r.addStrokeDabs([
          { x: op.x, y: op.y, size: 5, flowAlpha: 1 },
          { x: op.x + 2, y: op.y + 1, size: 5, flowAlpha: 1 },
        ]);
        const readback = r.endStroke();
        if (readback) commitStroke(buffers, layer, readback);
      }
      snap();
    }
    return { frames, stats: { ...r.stats } };
  } finally {
    r.dispose();
  }
}

export interface ByteIdentityResult {
  /** Step count including the initial composite. */
  steps: number;
  /** Human-readable mismatch descriptions (empty = byte-identical at every step). */
  mismatches: string[];
  /** Cache hits/misses the cached run accumulated. */
  cacheHits: number;
  cacheMisses: number;
}

/**
 * Runs the 50-op script with the cache on and off and compares every step byte for byte.
 * Both runs replay the same deterministic edits on the same machine, so any byte difference
 * means a cache key failed to capture a real input.
 */
export function verifyByteIdentical(): ByteIdentityResult {
  const cachedRun = runScript(true);
  const uncached = runScript(false).frames;
  const cached = cachedRun.frames;
  const mismatches: string[] = [];
  if (cached.length !== uncached.length) {
    mismatches.push(`step count ${cached.length} vs ${uncached.length}`);
  }
  const steps = Math.min(cached.length, uncached.length);
  for (let step = 0; step < steps; step++) {
    const a = cached[step]!;
    const b = uncached[step]!;
    if (a.length !== b.length) {
      mismatches.push(`step ${step}: length ${a.length} vs ${b.length}`);
      continue;
    }
    let differences = 0;
    let first = -1;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        differences++;
        if (first < 0) first = i;
      }
    }
    if (differences > 0) {
      const pixel = Math.floor(first / 4);
      mismatches.push(
        `step ${step}: ${differences} byte differences, first at (${pixel % WIDTH},${Math.floor(pixel / WIDTH)}) ch${first % 4}: ${a[first]} vs ${b[first]}`,
      );
    }
  }
  return {
    steps,
    mismatches: mismatches.slice(0, 10),
    cacheHits: cachedRun.stats.cacheHits,
    cacheMisses: cachedRun.stats.cacheMisses,
  };
}

/** Metadata-only document edits reuse the retained composite instead of recompositing it. */
export function metadataCompositeReused(): {
  compositeCount: number;
  identical: boolean;
} {
  const r = new Renderer({ passes: [] });
  r.attach(document.createElement('canvas'));
  try {
    const { layers, buffers } = baseStack();
    const doc = documentOf(WIDTH, HEIGHT, layers);
    r.setDocument(doc, buffers);
    const before = Array.from(r.readComposite());
    r.setDocument({ ...doc, activeLayerId: 'mid', selectedLayerIds: ['mid'] }, buffers);
    const after = Array.from(r.readComposite());
    return {
      compositeCount: r.stats.compositeCount,
      identical: before.every((value, index) => value === after[index]),
    };
  } finally {
    r.dispose();
  }
}

export interface StrokePreviewIdentityResult {
  /** Number of stroke batches compared, including one spacing-only empty batch. */
  steps: number;
  /** Human-readable mismatch descriptions (empty = every preview byte-identical). */
  mismatches: string[];
  /** Dirty-region patches the normal renderer actually used. */
  patchCount: number;
}

function byteMismatch(label: string, a: number[], b: number[]): string | null {
  if (a.length !== b.length) return `${label}: length ${a.length} vs ${b.length}`;
  let differences = 0;
  let first = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      differences++;
      if (first < 0) first = i;
    }
  }
  if (differences === 0) return null;
  const pixel = Math.floor(first / 4);
  return `${label}: ${differences} byte differences, first at (${pixel % WIDTH},${Math.floor(pixel / WIDTH)}) ch${first % 4}: ${a[first]} vs ${b[first]}`;
}

/**
 * Compares live stroke previews two ways at every batch: the production renderer patches its
 * retained composite dirty rectangle, while the control renderer is fully invalidated and
 * recomposites the same in-progress stroke from the bottom. The document deliberately crosses
 * masks, clipping, Pass Through and adjustment passes, so any scissor/patch byte drift is visible.
 */
export function strokePreviewByteIdentical(): StrokePreviewIdentityResult {
  const patched = new Renderer({ passes: [] });
  const control = new Renderer({ passes: [] });
  patched.attach(document.createElement('canvas'));
  control.attach(document.createElement('canvas'));
  try {
    const { layers, buffers } = strokePreviewStack();
    const doc = (): Document => documentOf(WIDTH, HEIGHT, layers);
    patched.setDocument(doc(), buffers);
    control.setDocument(doc(), buffers);
    void patched.readComposite();
    void control.readComposite();

    const base = layers.find((layer) => layer.id === 'base') as PixelLayer;
    const params = {
      ...defaultBrushParams(),
      size: 7,
      color: [250, 40, 40] as readonly [number, number, number],
    };
    if (!patched.beginStroke(base.buffer, params)) throw new Error('patched beginStroke failed');
    if (!control.beginStroke(base.buffer, params)) throw new Error('control beginStroke failed');

    const batches: readonly (readonly Dab[])[] = [
      [{ x: 6, y: 6, size: 7, flowAlpha: 0.65 }],
      [],
      [
        { x: 10, y: 8, size: 7, flowAlpha: 0.65 },
        { x: 14, y: 10, size: 7, flowAlpha: 0.65 },
      ],
      [{ x: 19, y: 12, size: 7, flowAlpha: 0.65 }],
      [{ x: 8, y: 13, size: 7, flowAlpha: 0.65 }],
    ];
    const mismatches: string[] = [];
    const patchStart = patched.stats.patchCount;
    batches.forEach((batch, index) => {
      patched.addStrokeDabs(batch);
      control.addStrokeDabs(batch);
      const actual = Array.from(patched.readComposite());
      // A fresh root array defeats metadata/layer reuse in the control renderer and forces the
      // always-correct full recomposite. The layer objects themselves are immutable and identical.
      control.setDocument(documentOf(WIDTH, HEIGHT, [...layers]), buffers);
      const expected = Array.from(control.readComposite());
      const mismatch = byteMismatch(`batch ${index}`, actual, expected);
      if (mismatch) mismatches.push(mismatch);
    });

    const patchedReadback = patched.endStroke();
    const controlReadback = control.endStroke();
    if (JSON.stringify(patchedReadback?.rect) !== JSON.stringify(controlReadback?.rect)) {
      mismatches.push(
        `readback rect ${JSON.stringify(patchedReadback?.rect)} vs ${JSON.stringify(controlReadback?.rect)}`,
      );
    } else if (patchedReadback && controlReadback) {
      const mismatch = byteMismatch(
        'readback',
        Array.from(patchedReadback.pixels),
        Array.from(controlReadback.pixels),
      );
      if (mismatch) mismatches.push(mismatch);
    }
    return {
      steps: batches.length,
      mismatches: mismatches.slice(0, 10),
      patchCount: patched.stats.patchCount - patchStart,
    };
  } finally {
    patched.dispose();
    control.dispose();
  }
}

function committedLiveAdjustment(type: AdjustmentParams['type']): AdjustmentParams {
  switch (type) {
    case 'hsl':
      return hsl(10);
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

function livePreviewStack(
  type: AdjustmentParams['type'],
  extraSuffix = false,
  hiddenClipped = false,
): Stack {
  const committed = committedLiveAdjustment(type);
  const layers: Layer[] = [
    pixelLayer('base', { width: WIDTH, height: HEIGHT }),
    pixelLayer('mid', {
      width: WIDTH,
      height: HEIGHT,
      blendMode: 'multiply',
      opacity: 0.8,
      mask: { buffer: 'mid-mask', enabled: true },
    }),
    adjustment('adj-live', committed, {
      opacity: 0.92,
      blendMode: 'color-dodge',
      mask: { buffer: 'adj-mask', enabled: true },
    }),
    pixelLayer('top', {
      width: WIDTH,
      height: HEIGHT,
      blendMode: 'screen',
      opacity: 0.9,
      offsetX: 2,
      offsetY: -1,
      mask: { buffer: 'top-mask', enabled: true },
    }),
  ];
  if (hiddenClipped) {
    // Even though this member is hidden, its structural presence makes the adjustment a clipping
    // base in the general walk. The fast path must therefore decline this stack too.
    layers.splice(
      3,
      0,
      pixelLayer('hidden-clipped', {
        width: WIDTH,
        height: HEIGHT,
        visible: false,
        clipped: true,
      }),
    );
  }
  if (extraSuffix) {
    layers.push(
      pixelLayer('extra', {
        width: WIDTH,
        height: HEIGHT,
        blendMode: 'exclusion',
        opacity: 0.7,
      }),
    );
  }
  const mask = (seed: number): Uint8Array => {
    const values = new Uint8Array(WIDTH * HEIGHT);
    for (let i = 0; i < values.length; i++) values[i] = (seed + i * 11) % 256;
    return values;
  };
  const buffers: Buffers = buffersOf({
    'base-pixels': noise(WIDTH, HEIGHT, 0xe101),
    'mid-pixels': noise(WIDTH, HEIGHT, 0xe102),
    'mid-mask': mask(17),
    'adj-mask': mask(43),
    'top-pixels': noise(WIDTH, HEIGHT, 0xe103),
    'top-mask': mask(91),
    'hidden-clipped-pixels': noise(WIDTH, HEIGHT, 0xe105),
    'extra-pixels': noise(WIDTH, HEIGHT, 0xe104),
  });
  return { layers, buffers };
}

/** Non-identity live params of each type; `step` changes them like successive pointer frames. */
function livePreviewAdjustment(
  type: AdjustmentParams['type'],
  step: number,
): AdjustmentLayer['adjustment'] {
  switch (type) {
    case 'hsl':
      return hsl(55 + step * 31);
    case 'curves': {
      const params = defaultCurvesParams();
      params.rgb = [
        { x: 0, y: 8 + step * 5 },
        { x: 96, y: 150 - step * 9 },
        { x: 255, y: 246 },
      ];
      params.r = [
        { x: 0, y: 0 },
        { x: 128, y: 110 + step * 20 },
        { x: 255, y: 255 },
      ];
      params.g = [
        { x: 0, y: 20 },
        { x: 128, y: 150 },
        { x: 255, y: 235 - step * 8 },
      ];
      return { type, params };
    }
    case 'levels': {
      const params = defaultLevelsParams();
      params.rgb = {
        inBlack: 6 + step,
        inWhite: 242 - step,
        gamma: 1.08,
        outBlack: 3,
        outWhite: 252,
      };
      params.r = {
        inBlack: 12,
        inWhite: 230,
        gamma: 0.82 + step * 0.07,
        outBlack: 0,
        outWhite: 255,
      };
      params.g = { inBlack: 0, inWhite: 248, gamma: 1.2, outBlack: 10 + step * 3, outWhite: 250 };
      params.b = { inBlack: 4, inWhite: 236, gamma: 0.95, outBlack: 0, outWhite: 244 - step * 4 };
      return { type, params };
    }
    case 'exposure':
      return { type, params: { exposure: 0.45 + step * 0.3, offset: 0.008, gamma: 1.12 } };
    case 'splitTone':
      return {
        type,
        params: {
          shadowHue: 230,
          shadowAmount: 50 + step * 40,
          highlightHue: 63,
          highlightAmount: 52,
        },
      };
    default:
      return { type, params: { amount: 40 + step * 48 } };
  }
}

function copyCanvasPixels(canvas: HTMLCanvasElement): number[] {
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const context = copy.getContext('2d');
  if (!context) throw new Error('2D context unavailable');
  context.drawImage(canvas, 0, 0);
  return Array.from(context.getImageData(0, 0, copy.width, copy.height).data);
}

interface LiveRenderRun {
  first: number[];
  second: number[];
  firstDraws: number;
  secondDraws: number;
}

function renderLivePreviewRun(
  type: AdjustmentParams['type'],
  compositeCache: boolean,
  forceRgba8: boolean,
  stack: Stack = livePreviewStack(type),
): LiveRenderRun {
  const renderer = new Renderer({ passes: [], compositeCache, forceRgba8 });
  const canvas = document.createElement('canvas');
  renderer.attach(canvas);
  try {
    const { layers, buffers } = stack;
    renderer.setDocument(documentOf(WIDTH, HEIGHT, layers), buffers);
    renderer.setViewport(
      createViewport({
        canvasWidth: 64,
        canvasHeight: 48,
        panX: 3,
        panY: 4,
        zoom: 1.5,
        devicePixelRatio: 1,
      }),
    );
    const render = (step: number): { pixels: number[]; draws: number } => {
      const preview = livePreviewAdjustment(type, step);
      const before = renderer.stats.drawCount;
      renderer.setAdjustmentPreview({ layerId: 'adj-live', params: preview.params });
      if (!renderer.render()) throw new Error('live preview render() did not draw');
      return { pixels: copyCanvasPixels(canvas), draws: renderer.stats.drawCount - before };
    };
    const first = render(0);
    const second = render(1);
    return {
      first: first.pixels,
      second: second.pixels,
      firstDraws: first.draws,
      secondDraws: second.draws,
    };
  } finally {
    renderer.dispose();
  }
}

export interface LiveAdjustmentPreviewIdentityResult {
  /** All adjustment types in both intermediate precision modes. */
  cases: number;
  mismatches: string[];
  fastFirstDraws: number[];
  fastSecondDraws: number[];
  controlFirstDraws: number[];
  controlSecondDraws: number[];
  fallbackFastSecondDraws: number;
  fallbackControlSecondDraws: number;
  hiddenClippedFastSecondDraws: number;
  hiddenClippedControlSecondDraws: number;
}

/**
 * Compares the screen-space live-preview fast path with the unfused production composite for
 * every adjustment type, in both RGBA16F and forced-RGBA8 intermediate modes. The control uses
 * the same preview override but no composite cache, which makes it ineligible for the fast path.
 * A second preview frame also proves the cached prefix hit reduces the fast path to one canvas
 * draw. The fallback case adds a second visible suffix layer, so both renderers must use the
 * general compositing walk and remain byte-identical there as well.
 */
export function liveAdjustmentPreviewByteIdentical(): LiveAdjustmentPreviewIdentityResult {
  const types: readonly AdjustmentParams['type'][] = [
    'hsl',
    'curves',
    'levels',
    'exposure',
    ...Object.values(EXTENDED_ADJUSTMENT_CASES).map(({ adjustment }) => adjustment.type),
  ];
  const mismatches: string[] = [];
  const fastFirstDraws: number[] = [];
  const fastSecondDraws: number[] = [];
  const controlFirstDraws: number[] = [];
  const controlSecondDraws: number[] = [];
  let cases = 0;
  for (const type of types) {
    for (const forceRgba8 of [false, true]) {
      const label = `${type}${forceRgba8 ? ' rgba8' : ' rgba16f'}`;
      const fast = renderLivePreviewRun(type, true, forceRgba8);
      const control = renderLivePreviewRun(type, false, forceRgba8);
      const firstMismatch = byteMismatch(`${label} first`, fast.first, control.first);
      const secondMismatch = byteMismatch(`${label} second`, fast.second, control.second);
      if (firstMismatch) mismatches.push(firstMismatch);
      if (secondMismatch) mismatches.push(secondMismatch);
      fastFirstDraws.push(fast.firstDraws);
      fastSecondDraws.push(fast.secondDraws);
      controlFirstDraws.push(control.firstDraws);
      controlSecondDraws.push(control.secondDraws);
      cases++;
    }
  }

  const extraSuffix = livePreviewStack('hsl', true);
  const fallbackFast = renderLivePreviewRun('hsl', true, false, extraSuffix);
  const fallbackControl = renderLivePreviewRun('hsl', false, false, extraSuffix);
  const fallbackMismatch = byteMismatch(
    'fallback second',
    fallbackFast.second,
    fallbackControl.second,
  );
  if (fallbackMismatch) mismatches.push(fallbackMismatch);

  const hiddenClipped = livePreviewStack('hsl', false, true);
  const hiddenClippedFast = renderLivePreviewRun('hsl', true, false, hiddenClipped);
  const hiddenClippedControl = renderLivePreviewRun('hsl', false, false, hiddenClipped);
  const hiddenClippedMismatch = byteMismatch(
    'hidden clipped suffix second',
    hiddenClippedFast.second,
    hiddenClippedControl.second,
  );
  if (hiddenClippedMismatch) mismatches.push(hiddenClippedMismatch);

  return {
    cases,
    mismatches: mismatches.slice(0, 10),
    fastFirstDraws,
    fastSecondDraws,
    controlFirstDraws,
    controlSecondDraws,
    fallbackFastSecondDraws: fallbackFast.secondDraws,
    fallbackControlSecondDraws: fallbackControl.secondDraws,
    hiddenClippedFastSecondDraws: hiddenClippedFast.secondDraws,
    hiddenClippedControlSecondDraws: hiddenClippedControl.secondDraws,
  };
}

export function extendedSuffixPreviewByteIdentical(): {
  label: string;
  mismatches: string[];
  expectedFastPath: boolean;
  secondDraws: number;
  controlSecondDraws: number;
}[] {
  const { buffers } = livePreviewStack('contrast');
  const base = pixelLayer('base', { width: WIDTH, height: HEIGHT });
  return (['unmasked', 'masked', 'blended'] as const).flatMap((scenario) => {
    const layers = [
      base,
      ...Object.values(EXTENDED_ADJUSTMENT_CASES).map(({ adjustment: value }, index) =>
        adjustment(index === 0 ? 'adj-live' : value.type, value, {
          opacity: 0.53 + index * 0.05,
          mask:
            scenario === 'masked' && value.type === 'warmth'
              ? { enabled: true, buffer: 'mid-mask' }
              : null,
          blendMode: scenario === 'blended' && value.type === 'fade' ? 'screen' : 'normal',
        }),
      ),
    ];
    return [false, true].map((forceRgba8) => {
      const label = `${scenario} ${forceRgba8 ? 'rgba8' : 'rgba16f'}`;
      const actual = renderLivePreviewRun('contrast', true, forceRgba8, { layers, buffers });
      const control = renderLivePreviewRun('contrast', false, forceRgba8, { layers, buffers });
      const mismatches = [
        byteMismatch(`${label} first`, actual.first, control.first),
        byteMismatch(`${label} second`, actual.second, control.second),
      ].filter((value) => value !== null);
      if (!byteMismatch(label, control.first, control.second)) {
        mismatches.push(`${label} fixture produced identical frames for different Contrast values`);
      }
      return {
        label,
        mismatches,
        expectedFastPath: scenario === 'unmasked' && !forceRgba8,
        secondDraws: actual.secondDraws,
        controlSecondDraws: control.secondDraws,
      };
    });
  });
}

/** Replacing each extended layer's parameters must invalidate retained composite results. */
export function extendedAdjustmentCacheEdits(): { edited: string[]; failures: string[] } {
  const cached = new Renderer({ passes: [] });
  const uncached = new Renderer({ passes: [], compositeCache: false });
  cached.attach(document.createElement('canvas'));
  uncached.attach(document.createElement('canvas'));
  try {
    const { buffers } = baseStack();
    const base = pixelLayer('base', { width: WIDTH, height: HEIGHT });
    const edited: string[] = [];
    const failures: string[] = [];
    const render = (renderer: Renderer, layer: AdjustmentLayer): number[] => {
      renderer.setDocument(documentOf(WIDTH, HEIGHT, [base, layer]), buffers);
      return Array.from(renderer.readComposite());
    };
    for (const { adjustment: maximum } of Object.values(EXTENDED_ADJUSTMENT_CASES)) {
      const neutral = adjustment('edited', defaultExtendedAdjustment(maximum.type));
      const initial = render(cached, neutral);
      const updated = withParams(neutral, maximum);
      const actual = render(cached, updated);
      const expected = render(uncached, updated);
      const mismatch = byteMismatch(maximum.type, actual, expected);
      if (mismatch) failures.push(mismatch);
      if (byteMismatch(maximum.type, initial, expected)) edited.push(maximum.type);
      const restored = byteMismatch(`${maximum.type} restored`, render(cached, neutral), initial);
      if (restored) failures.push(restored);
    }
    return { edited, failures };
  } finally {
    cached.dispose();
    uncached.dispose();
  }
}

export interface DragFrame {
  /** Stat deltas of this frame relative to the previous one. */
  draws: number;
  composites: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface DragTrace {
  /** Total layer count of the document. */
  layerCount: number;
  /** Index of the adjustment layer being dragged. */
  draggedIndex: number;
  /** Stat deltas per simulated drag frame (10 repeated parameter changes). */
  frames: DragFrame[];
  /** The composite after the drag, for cross-checking against an uncached drag. */
  finalPixels: number[];
}

/**
 * Simulates a live drag: an initial composite, then 10 repeated parameter changes on the same
 * adjustment layer (index 2 of 4). With the cache the layers below it composite once during
 * the whole drag instead of once per frame.
 */
export function dragTrace(compositeCache = true): DragTrace {
  const r = new Renderer({ passes: [], compositeCache });
  r.attach(document.createElement('canvas'));
  try {
    const { buffers } = baseStack();
    let layers = baseStack().layers;
    const doc = (): Document => documentOf(WIDTH, HEIGHT, layers);
    r.setDocument(doc(), buffers);
    void r.readComposite();
    const frames: DragFrame[] = [];
    let previous: RendererStats = { ...r.stats };
    for (let frame = 0; frame < 10; frame++) {
      const target = layers.find((layer) => layer.id === 'adj-hsl') as AdjustmentLayer;
      layers = replaceLayer(layers, 'adj-hsl', withParams(target, hsl(frame * 13 - 40)));
      r.setDocument(doc(), buffers);
      void r.readComposite();
      const current = { ...r.stats };
      frames.push({
        draws: current.drawCount - previous.drawCount,
        composites: current.compositeCount - previous.compositeCount,
        cacheHits: current.cacheHits - previous.cacheHits,
        cacheMisses: current.cacheMisses - previous.cacheMisses,
      });
      previous = current;
    }
    return {
      layerCount: layers.length,
      draggedIndex: layers.findIndex((layer) => layer.id === 'adj-hsl'),
      frames,
      finalPixels: Array.from(r.readComposite()),
    };
  } finally {
    r.dispose();
  }
}

/** Cross-check: the cached and the uncached drag must end in byte-identical composites. */
export function dragByteIdentical(): { identical: boolean; differences: number } {
  const cached = dragTrace(true).finalPixels;
  const uncached = dragTrace(false).finalPixels;
  let differences = 0;
  for (let i = 0; i < Math.min(cached.length, uncached.length); i++) {
    if (cached[i] !== uncached[i]) differences++;
  }
  return { identical: differences === 0 && cached.length === uncached.length, differences };
}
