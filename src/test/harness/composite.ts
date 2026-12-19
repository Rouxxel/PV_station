// Renderer/compositor probes for e2e/gpu/composite.spec.ts. Fixtures are built here (in the
// page) from the shared compositing builders; every function takes and returns plain data so it
// can be called through page.evaluate.

import { compositeDocument } from '../../core/compositing/reference.ts';
import type { BlendMode, Document, Layer, Rect } from '../../core/document/types.ts';
import { createViewport } from '../../core/geometry/viewport.ts';
import { Renderer } from '../../render/renderer.ts';
import {
  BACKDROP_RGB8,
  EXPECTED_BLEND,
  SEMI_BACKDROP_ALPHA8,
  SEMI_SOURCE_ALPHA8,
  SOURCE_RGB8,
  rgba8,
} from '../fixtures/compositing/blendCases.ts';
import {
  buffersOf,
  documentOf,
  groupLayer,
  maskValues,
  pixelLayer,
  rgbaPixels,
  solidRgba,
  type Rgba8,
} from '../fixtures/compositing/builders.ts';

type Buffers = Map<string, Uint8ClampedArray | Uint8Array>;

interface Fixture {
  doc: Document;
  buffers: Buffers;
  rect?: Rect;
}

const RED: Rgba8 = [255, 0, 0, 255];
const GREEN: Rgba8 = [0, 255, 0, 255];
const BLUE: Rgba8 = [0, 0, 255, 255];
const BLACK: Rgba8 = [0, 0, 0, 255];
const WHITE: Rgba8 = [255, 255, 255, 255];
const CLEAR: Rgba8 = [0, 0, 0, 0];

const BLEND_MODES = Object.keys(EXPECTED_BLEND) as BlendMode[];

/** One-pixel document: backdrop layer `bottom` under source layer `top`. */
function twoPixelStack(bottom: Rgba8, top: Rgba8, topOverrides: Partial<Layer> = {}): Fixture {
  return {
    doc: documentOf(1, 1, [
      pixelLayer('bottom'),
      { ...pixelLayer('top'), ...topOverrides } as Layer,
    ]),
    buffers: buffersOf({
      'bottom-pixels': rgbaPixels([bottom]),
      'top-pixels': rgbaPixels([top]),
    }),
  };
}

/** Small deterministic PRNG (LCG) so the mixed-stack fixture is identical on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function noise(width: number, height: number, next: () => number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = Math.floor(next() * 256);
    pixels[i + 1] = Math.floor(next() * 256);
    pixels[i + 2] = Math.floor(next() * 256);
    // Bias towards the extremes: transparent, nearly transparent, nearly opaque, opaque.
    const pick = next();
    pixels[i + 3] =
      pick < 0.15
        ? 0
        : pick < 0.25
          ? 1
          : pick < 0.35
            ? 254
            : pick < 0.6
              ? 255
              : Math.floor(next() * 256);
  }
  return pixels;
}

/** Every blend mode stacked over noise, with offsets, masks and partial opacity. */
function mixedStack(): Fixture {
  const next = random(0x5eed);
  const width = 17;
  const height = 13;
  const layers: Layer[] = [pixelLayer('base', { width, height })];
  const buffers: Buffers = new Map([['base-pixels', noise(width, height, next)]]);
  BLEND_MODES.forEach((mode, index) => {
    const id = `l${index}`;
    const layerWidth = 5 + (index % 7);
    const layerHeight = 4 + (index % 5);
    const masked = index % 3 === 0;
    layers.push(
      pixelLayer(id, {
        blendMode: mode,
        width: layerWidth,
        height: layerHeight,
        offsetX: ((index * 5) % (width + 2)) - 2,
        offsetY: ((index * 3) % (height + 2)) - 2,
        opacity: index % 4 === 1 ? 0.5 : index % 4 === 2 ? 0.8 : 1,
        mask: masked ? { buffer: `${id}-mask`, enabled: true } : null,
      }),
    );
    buffers.set(`${id}-pixels`, noise(layerWidth, layerHeight, next));
    if (masked) {
      const mask = new Uint8Array(width * height);
      for (let i = 0; i < mask.length; i++) mask[i] = Math.floor(next() * 256);
      buffers.set(`${id}-mask`, mask);
    }
  });
  return { doc: documentOf(width, height, layers), buffers };
}

function alphaRamp(): Fixture {
  const pixels: Rgba8[] = [];
  for (let alpha = 1; alpha <= 255; alpha++) pixels.push([255, 128, 1, alpha], [7, 200, 33, alpha]);
  return {
    doc: documentOf(pixels.length, 1, [pixelLayer('layer', { width: pixels.length })]),
    buffers: buffersOf({ 'layer-pixels': rgbaPixels(pixels) }),
  };
}

function maskFixture(enabled: boolean): Fixture {
  return {
    doc: documentOf(2, 1, [
      pixelLayer('bottom', { width: 2 }),
      pixelLayer('top', { width: 2, mask: { buffer: 'mask', enabled } }),
    ]),
    buffers: buffersOf({
      'bottom-pixels': solidRgba(2, 1, BLACK),
      'top-pixels': solidRgba(2, 1, WHITE),
      mask: maskValues([51, 255]),
    }),
  };
}

const FIXTURES: Record<string, () => Fixture> = {
  ...Object.fromEntries(
    BLEND_MODES.flatMap((mode) => [
      [
        `opaque-${mode}`,
        () =>
          twoPixelStack(rgba8(BACKDROP_RGB8, 255), rgba8(SOURCE_RGB8, 255), { blendMode: mode }),
      ],
      [
        `semi-${mode}`,
        () =>
          twoPixelStack(
            rgba8(BACKDROP_RGB8, SEMI_BACKDROP_ALPHA8),
            rgba8(SOURCE_RGB8, SEMI_SOURCE_ALPHA8),
            { blendMode: mode },
          ),
      ],
    ]),
  ),
  'blend-over-transparent': () => ({
    doc: documentOf(1, 1, [pixelLayer('top', { blendMode: 'multiply' })]),
    buffers: buffersOf({ 'top-pixels': rgbaPixels([[153, 255, 0, 153]]) }),
  }),
  'semi-over-semi-opacity': () => ({
    doc: documentOf(1, 1, [
      pixelLayer('bottom', { opacity: 0.5 }),
      pixelLayer('top', { opacity: 0.5 }),
    ]),
    buffers: buffersOf({ 'bottom-pixels': rgbaPixels([BLUE]), 'top-pixels': rgbaPixels([RED]) }),
  }),
  'transparent-pixels': () => ({
    doc: documentOf(2, 1, [pixelLayer('bottom', { width: 2 }), pixelLayer('top', { width: 2 })]),
    buffers: buffersOf({
      'bottom-pixels': rgbaPixels([BLUE, CLEAR]),
      'top-pixels': rgbaPixels([
        [255, 0, 0, 0],
        [255, 255, 255, 0],
      ]),
    }),
  }),
  'alpha-1': () => twoPixelStack(BLUE, [255, 0, 0, 1]),
  'alpha-254': () => twoPixelStack(BLUE, [255, 0, 0, 254]),
  'alpha-ramp': alphaRamp,
  'transparent-edges': () => ({
    doc: documentOf(4, 1, [
      pixelLayer('bottom', { width: 4 }),
      pixelLayer('top', { width: 2, offsetX: 1 }),
    ]),
    buffers: buffersOf({
      'bottom-pixels': solidRgba(4, 1, BLUE),
      'top-pixels': solidRgba(2, 1, RED),
    }),
  }),
  'off-canvas': () => ({
    doc: documentOf(3, 3, [
      pixelLayer('topLeft', { buffer: 'corner', width: 2, height: 2, offsetX: -1, offsetY: -1 }),
      pixelLayer('bottomRight', { buffer: 'corner', width: 2, height: 2, offsetX: 2, offsetY: 2 }),
      pixelLayer('outside', { buffer: 'corner', width: 2, height: 2, offsetX: 5, offsetY: -4 }),
    ]),
    buffers: buffersOf({ corner: rgbaPixels([RED, GREEN, BLUE, WHITE]) }),
  }),
  'mask-enabled': () => maskFixture(true),
  'mask-disabled': () => maskFixture(false),
  'mask-document-space': () => ({
    doc: documentOf(3, 1, [
      pixelLayer('layer', { width: 1, offsetX: 2, mask: { buffer: 'mask', enabled: true } }),
    ]),
    buffers: buffersOf({ 'layer-pixels': rgbaPixels([RED]), mask: maskValues([0, 0, 255]) }),
  }),
  'opacity-half': () => twoPixelStack(BLACK, WHITE, { opacity: 0.5 }),
  'opacity-half-alone': () => ({
    doc: documentOf(1, 1, [pixelLayer('top', { opacity: 0.5 })]),
    buffers: buffersOf({ 'top-pixels': rgbaPixels([RED]) }),
  }),
  'hidden-layer': () => twoPixelStack(BLUE, RED, { visible: false }),
  'empty-stack': () => ({ doc: documentOf(2, 2, []), buffers: new Map() }),
  'mixed-stack': mixedStack,
  'mixed-stack-rect': () => ({ ...mixedStack(), rect: { x: 3, y: 2, width: 9, height: 7 } }),
};

export function fixtureNames(): string[] {
  return Object.keys(FIXTURES);
}

/** One renderer per page: browsers cap the number of live WebGL contexts. */
let shared: Renderer | undefined;

function renderer(): Renderer {
  if (!shared) {
    shared = new Renderer({ passes: [] });
    shared.attach(document.createElement('canvas'));
  }
  return shared;
}

export interface FixtureComparison {
  width: number;
  height: number;
  /** Straight RGBA8 from the GPU (`readComposite`). */
  gpu: number[];
  /** Straight RGBA8 from the CPU reference (`compositeDocument`). */
  cpu: number[];
  floatFallback: boolean;
}

/** Composites fixture `name` on the GPU and with the CPU reference. */
export function compareFixture(name: string): FixtureComparison {
  const build = FIXTURES[name];
  if (!build) throw new Error(`Unknown fixture ${name}`);
  const { doc, buffers, rect } = build();
  const r = renderer();
  r.setDocument(doc, buffers);
  const gpu = r.readComposite(rect);
  const cpu = compositeDocument(doc, buffers, rect ? { rect } : {}).toStraightRgba8();
  return {
    width: rect?.width ?? doc.width,
    height: rect?.height ?? doc.height,
    gpu: Array.from(gpu),
    cpu: Array.from(cpu),
    floatFallback: r.floatFallback,
  };
}

/** `compositeLayers` (merge/flatten path) against the CPU reference for the mixed stack. */
export function compareCompositeLayers(): { gpu: number[]; cpu: number[] } {
  const { doc, buffers } = mixedStack();
  const r = renderer();
  r.setDocument(doc, new Map([...buffers].filter(([id]) => id !== 'l1-pixels')));
  // Layer l1 plus the top three layers; `l1-pixels` is only supplied to this call.
  const subset = [doc.layers[2]!, ...doc.layers.slice(-3)];
  const gpu = r.compositeLayers(subset, buffers);
  const cpu = compositeDocument({ ...doc, layers: subset }, buffers).toStraightRgba8();
  return { gpu: Array.from(gpu), cpu: Array.from(cpu) };
}

/** Error name/code from the GPU and the CPU reference for a document with a group. */
export function unsupportedErrors(): { gpu: string; cpu: string } {
  const doc = documentOf(1, 1, [pixelLayer('bottom'), groupLayer('group')]);
  const buffers = buffersOf({ 'bottom-pixels': rgbaPixels([RED]) });
  const describe = (run: () => unknown): string => {
    try {
      run();
      return 'no error';
    } catch (error) {
      const code = (error as { code?: string }).code;
      return error instanceof Error ? `${error.name}:${code ?? ''}` : String(error);
    }
  };
  const r = renderer();
  r.setDocument(doc, buffers);
  return {
    gpu: describe(() => r.readComposite()),
    cpu: describe(() => compositeDocument(doc, buffers)),
  };
}

export interface DrawCountTrace {
  step: string;
  drew: boolean;
  drawCount: number;
  compositeCount: number;
  uploadCount: number;
}

/** Walks through render calls with and without changes, recording the instrumented counters. */
export function drawCountTrace(): DrawCountTrace[] {
  const r = new Renderer({ passes: [] });
  const canvas = document.createElement('canvas');
  r.attach(canvas);
  const trace: DrawCountTrace[] = [];
  const record = (step: string, drew: boolean): void => {
    trace.push({ step, drew, ...r.stats });
  };
  try {
    const doc = documentOf(4, 4, [
      pixelLayer('a', { width: 4, height: 4 }),
      pixelLayer('b', { width: 2, height: 2 }),
    ]);
    const a = solidRgba(4, 4, BLUE);
    const b = solidRgba(2, 2, RED);
    const viewport = createViewport({ canvasWidth: 16, canvasHeight: 16, panX: 2, panY: 2 });
    r.setDocument(doc, buffersOf({ 'a-pixels': a, 'b-pixels': b }));
    record('setDocument', false);
    r.setViewport(viewport);
    record('first render', r.render());
    record('render again', r.render());
    r.setDocument(doc, buffersOf({ 'a-pixels': a, 'b-pixels': b }));
    r.setViewport(createViewport({ canvasWidth: 16, canvasHeight: 16, panX: 2, panY: 2 }));
    record('same document, equal viewport', r.render());
    r.setViewport(createViewport({ canvasWidth: 16, canvasHeight: 16, panX: 3, panY: 2 }));
    record('viewport changed', r.render());
    record('render after viewport change', r.render());
    r.setDocument(doc, buffersOf({ 'a-pixels': a, 'b-pixels': solidRgba(2, 2, GREEN) }));
    record('buffer replaced', r.render());
    r.uploadBuffer('a-pixels', solidRgba(4, 4, WHITE));
    record('uploadBuffer', r.render());
    record('render after upload', r.render());
    return trace;
  } finally {
    r.dispose();
  }
}

export interface CanvasReadback {
  width: number;
  height: number;
  /** Canvas pixels as straight RGBA8, row 0 = top. */
  pixels: number[];
}

/** Renders `doc` through `viewport` and reads the canvas back in the same task. */
function renderToPixels(
  doc: Document,
  buffers: Buffers,
  init: { canvasWidth: number; canvasHeight: number; panX: number; panY: number; zoom: number },
): CanvasReadback {
  const r = new Renderer({ passes: [] });
  const canvas = document.createElement('canvas');
  r.attach(canvas);
  try {
    r.setDocument(doc, buffers);
    r.setViewport(createViewport({ ...init, devicePixelRatio: 1 }));
    if (!r.render()) throw new Error('render() did not draw');
    // The drawing buffer is not preserved: copy it before this task ends.
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable');
    ctx.drawImage(canvas, 0, 0);
    const data = ctx.getImageData(0, 0, copy.width, copy.height).data;
    return { width: copy.width, height: copy.height, pixels: Array.from(data) };
  } finally {
    r.dispose();
  }
}

/** 1-px black/white checker document (`docWidth`×`docHeight`) rendered at 100 % zoom, DPR 1. */
export function renderPixelChecker(init: {
  docWidth: number;
  docHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  panX: number;
  panY: number;
}): CanvasReadback {
  const pixels: Rgba8[] = [];
  for (let y = 0; y < init.docHeight; y++) {
    for (let x = 0; x < init.docWidth; x++) pixels.push((x + y) % 2 === 0 ? BLACK : WHITE);
  }
  const doc = documentOf(init.docWidth, init.docHeight, [
    pixelLayer('checker', { width: init.docWidth, height: init.docHeight }),
  ]);
  return renderToPixels(doc, buffersOf({ 'checker-pixels': rgbaPixels(pixels) }), {
    canvasWidth: init.canvasWidth,
    canvasHeight: init.canvasHeight,
    panX: init.panX,
    panY: init.panY,
    zoom: 1,
  });
}

/** A document whose left half is transparent and right half 50 % red, filling the canvas. */
export function renderTransparency(size: number): CanvasReadback {
  const half = size / 2;
  const doc = documentOf(size, size, [
    pixelLayer('right', { width: half, height: size, offsetX: half }),
  ]);
  return renderToPixels(
    doc,
    buffersOf({ 'right-pixels': solidRgba(half, size, [255, 0, 0, 128]) }),
    {
      canvasWidth: size,
      canvasHeight: size,
      panX: 0,
      panY: 0,
      zoom: 1,
    },
  );
}
