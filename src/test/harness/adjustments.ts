// Adjustment-layer GPU-vs-CPU probes for e2e/gpu/adjustments.spec.ts. Fixtures are built in
// the page and every function takes/returns plain data so Playwright can cross the evaluate boundary.

import {
  defaultExtendedAdjustment,
  type ExtendedAdjustmentType,
} from '../../core/adjustments/extended.ts';
import { compositeDocument } from '../../core/compositing/reference.ts';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  Document,
  Layer,
  Rect,
} from '../../core/document/types.ts';
import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../../core/adjustments/types.ts';
import { Renderer } from '../../render/renderer.ts';
import { EXTENDED_ADJUSTMENT_CASES } from '../fixtures/adjustments/extendedCases.ts';
import { buffersOf, documentOf, groupLayer, pixelLayer } from '../fixtures/compositing/builders.ts';

const WIDTH = 16;
const HEIGHT = 12;

type Buffers = Map<string, Uint8ClampedArray | Uint8Array>;

interface Fixture {
  doc: Document;
  buffers: Buffers;
}

/** Small deterministic PRNG so every fixture is identical on every run. */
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
    const pick = next();
    const alpha =
      pick < 0.1
        ? 0
        : pick < 0.18
          ? 1
          : pick < 0.3
            ? 254
            : pick < 0.72
              ? 255
              : 64 + Math.floor(next() * 160);
    pixels[i] = alpha === 0 ? 0 : Math.floor(next() * 256);
    pixels[i + 1] = alpha === 0 ? 0 : Math.floor(next() * 256);
    pixels[i + 2] = alpha === 0 ? 0 : Math.floor(next() * 256);
    pixels[i + 3] = alpha;
  }
  return pixels;
}

/**
 * Noise whose alpha is only 0 or 255. The fixture composites it with Normal at full opacity,
 * so where it is transparent the bottom layer's straight bytes survive unchanged and where it
 * is opaque it replaces them. That keeps the adjustment input exactly byte-valued even though
 * the backdrop alpha is often fractional. Curves quantizes its input to a byte index; feeding it
 * arbitrary fractional composites would make the strict ±2 comparison depend on RGBA16F noise
 * around a `Math.round` boundary rather than on the adjustment implementation being tested.
 */
function binaryAlphaNoise(width: number, height: number, seed: number): Uint8ClampedArray {
  const pixels = noise(width, height, seed);
  for (let i = 0; i < pixels.length; i += 4) {
    if ((pixels[i + 3] ?? 0) < 128) {
      pixels[i] = 0;
      pixels[i + 1] = 0;
      pixels[i + 2] = 0;
      pixels[i + 3] = 0;
    } else {
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

function gradientMask(width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      mask[y * width + x] = Math.round((x * 255) / (width - 1));
    }
  }
  return mask;
}

function baseLayers(): Layer[] {
  return [
    pixelLayer('base', { width: WIDTH, height: HEIGHT }),
    pixelLayer('top', { width: WIDTH, height: HEIGHT }),
  ];
}

function baseBuffers(): Buffers {
  return buffersOf({
    'base-pixels': noise(WIDTH, HEIGHT, 0xad01),
    'top-pixels': binaryAlphaNoise(WIDTH, HEIGHT, 0xad02),
    'gradient-mask': gradientMask(WIDTH, HEIGHT),
    'zero-mask': new Uint8Array(WIDTH * HEIGHT),
    'full-mask': new Uint8Array(WIDTH * HEIGHT).fill(255),
  });
}

function adjustment(
  id: string,
  params: AdjustmentParams,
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

function fixture(id: string, params: AdjustmentParams, overrides = {}): Fixture {
  return {
    doc: documentOf(WIDTH, HEIGHT, [...baseLayers(), adjustment(id, params, overrides)]),
    buffers: baseBuffers(),
  };
}

function hslDefault(): AdjustmentParams {
  return { type: 'hsl', params: defaultHslParams() };
}

function hslTypical(): AdjustmentParams {
  const params = defaultHslParams();
  params.master = { hue: 18, saturation: 12, lightness: -4 };
  params.ranges.reds = { hue: 35, saturation: 20, lightness: 5 };
  params.ranges.greens = { hue: -25, saturation: -18, lightness: 8 };
  params.ranges.blues = { hue: 42, saturation: 14, lightness: -7 };
  return { type: 'hsl', params };
}

function hslExtreme(): AdjustmentParams {
  const params = defaultHslParams();
  params.master = { hue: 180, saturation: 100, lightness: 100 };
  for (const range of Object.values(params.ranges)) {
    range.hue = -180;
    range.saturation = -100;
    range.lightness = -100;
  }
  return { type: 'hsl', params };
}

function curvesDefault(): AdjustmentParams {
  return { type: 'curves', params: defaultCurvesParams() };
}

function curvesTypical(): AdjustmentParams {
  const params = defaultCurvesParams();
  params.rgb = [
    { x: 0, y: 0 },
    { x: 64, y: 48 },
    { x: 192, y: 210 },
    { x: 255, y: 255 },
  ];
  params.r = [
    { x: 0, y: 8 },
    { x: 128, y: 150 },
    { x: 255, y: 246 },
  ];
  params.g = [
    { x: 0, y: 0 },
    { x: 96, y: 116 },
    { x: 255, y: 238 },
  ];
  params.b = [
    { x: 0, y: 18 },
    { x: 160, y: 148 },
    { x: 255, y: 255 },
  ];
  return { type: 'curves', params };
}

function curvesExtreme(): AdjustmentParams {
  const zero = [
    { x: 0, y: 0 },
    { x: 255, y: 0 },
  ];
  const full = [
    { x: 0, y: 255 },
    { x: 255, y: 255 },
  ];
  const zigzag = [
    { x: 0, y: 255 },
    { x: 64, y: 0 },
    { x: 128, y: 255 },
    { x: 192, y: 0 },
    { x: 255, y: 255 },
  ];
  const params = defaultCurvesParams();
  params.rgb = zigzag;
  params.r = zero;
  params.g = full;
  params.b = zigzag;
  return { type: 'curves', params };
}

function levelsDefault(): AdjustmentParams {
  return { type: 'levels', params: defaultLevelsParams() };
}

function levelsTypical(): AdjustmentParams {
  const params = defaultLevelsParams();
  params.rgb = { inBlack: 20, inWhite: 235, gamma: 1.2, outBlack: 5, outWhite: 250 };
  params.r = { inBlack: 8, inWhite: 248, gamma: 0.9, outBlack: 0, outWhite: 255 };
  params.g = { inBlack: 0, inWhite: 255, gamma: 1.35, outBlack: 10, outWhite: 245 };
  params.b = { inBlack: 16, inWhite: 240, gamma: 0.75, outBlack: 0, outWhite: 252 };
  return { type: 'levels', params };
}

function levelsExtreme(): AdjustmentParams {
  const params = defaultLevelsParams();
  // Half-byte endpoints keep the narrow transition severe without putting a byte-valued input
  // exactly on a gamma discontinuity that RGBA16F cannot resolve.
  params.rgb = { inBlack: 253.5, inWhite: 254.5, gamma: 9.99, outBlack: 255, outWhite: 0 };
  params.r = { inBlack: 0, inWhite: 1, gamma: 0.1, outBlack: 255, outWhite: 0 };
  params.g = { inBlack: 127, inWhite: 128, gamma: 9.99, outBlack: 0, outWhite: 255 };
  params.b = { inBlack: 254, inWhite: 255, gamma: 0.1, outBlack: 255, outWhite: 0 };
  return { type: 'levels', params };
}

function exposureDefault(): AdjustmentParams {
  return { type: 'exposure', params: defaultExposureParams() };
}

function exposureTypical(): AdjustmentParams {
  return { type: 'exposure', params: { exposure: 0.75, offset: 0.02, gamma: 1.1 } };
}

function exposureExtremePositive(): AdjustmentParams {
  return { type: 'exposure', params: { exposure: 20, offset: 0.5, gamma: 9.99 } };
}

function exposureExtremeNegative(): AdjustmentParams {
  return { type: 'exposure', params: { exposure: -20, offset: -0.5, gamma: 0.01 } };
}

interface Variant {
  params: AdjustmentParams;
  overrides?: Partial<Omit<AdjustmentLayer, 'kind' | 'id' | 'adjustment'>>;
}

function variants(type: 'hsl' | 'curves' | 'levels' | 'exposure'): Record<string, Variant> {
  const typical =
    type === 'hsl'
      ? hslTypical()
      : type === 'curves'
        ? curvesTypical()
        : type === 'levels'
          ? levelsTypical()
          : exposureTypical();
  const defaults =
    type === 'hsl'
      ? hslDefault()
      : type === 'curves'
        ? curvesDefault()
        : type === 'levels'
          ? levelsDefault()
          : exposureDefault();
  const extreme =
    type === 'hsl'
      ? hslExtreme()
      : type === 'curves'
        ? curvesExtreme()
        : type === 'levels'
          ? levelsExtreme()
          : exposureExtremePositive();
  return {
    default: { params: defaults },
    typical: { params: typical },
    extreme: { params: extreme },
    'opacity-half': { params: typical, overrides: { opacity: 0.5 } },
    'gradient-mask': {
      params: typical,
      overrides: { mask: { buffer: 'gradient-mask', enabled: true } },
    },
    'blend-difference': { params: typical, overrides: { blendMode: 'difference' } },
  };
}

const FIXTURES: Record<string, () => Fixture> = {};
for (const type of ['hsl', 'curves', 'levels', 'exposure'] as const) {
  for (const [variant, def] of Object.entries(variants(type))) {
    FIXTURES[`${type}-${variant}`] = () =>
      fixture(`${type}-${variant}`, def.params, def.overrides ?? {});
  }
}
FIXTURES['exposure-extreme-negative'] = () =>
  fixture('exposure-extreme-negative', exposureExtremeNegative());
FIXTURES['stacked-adjustments'] = () => {
  // Curves is first so its byte-indexed LUT still sees the byte-valued base composite;
  // the smoother adjustments after it tolerate the small RGBA16F representation error.
  const layers = [
    ...baseLayers(),
    adjustment('adj-curves', curvesTypical()),
    adjustment('adj-hsl', hslTypical()),
    adjustment('adj-levels', levelsTypical(), { opacity: 0.7 }),
    adjustment('adj-exposure', exposureTypical(), {
      mask: { buffer: 'gradient-mask', enabled: true },
    }),
  ];
  return { doc: documentOf(WIDTH, HEIGHT, layers), buffers: baseBuffers() };
};

for (const { adjustment: maximum } of Object.values(EXTENDED_ADJUSTMENT_CASES)) {
  FIXTURES[`${maximum.type}-maximum`] = () => fixture(maximum.type, maximum);
}
FIXTURES['mixed-extended-stack'] = () => {
  const { contrast, highlights, ...remaining } = EXTENDED_ADJUSTMENT_CASES;
  const layers = [
    ...baseLayers(),
    adjustment('mixed-hsl', hslTypical()),
    pixelLayer('isolation-base', {
      buffer: 'base-pixels',
      width: WIDTH,
      height: HEIGHT,
      opacity: 0.6,
    }),
    adjustment('clip-contrast', contrast.adjustment, { clipped: true, opacity: 0.72 }),
    {
      ...groupLayer('isolated', [
        pixelLayer('isolation-pixels', { buffer: 'top-pixels', width: WIDTH, height: HEIGHT }),
        adjustment('group-highlights', highlights.adjustment, {
          blendMode: 'screen',
          opacity: 0.33,
        }),
      ]),
      blendMode: 'normal' as const,
      opacity: 0.55,
    },
    ...Object.values(remaining).map(({ adjustment: value }) =>
      adjustment(`mixed-${value.type}`, value, {
        opacity: 0.6,
        mask: { buffer: 'gradient-mask', enabled: true },
      }),
    ),
    adjustment('mixed-exposure', exposureTypical(), { opacity: 0.18 }),
  ];
  return { doc: documentOf(WIDTH, HEIGHT, layers), buffers: baseBuffers() };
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
export function compareFixture(name: string, rect?: Rect): FixtureComparison {
  const build = FIXTURES[name];
  if (!build) throw new Error(`Unknown fixture ${name}`);
  return compare(build(), rect);
}

function compare({ doc, buffers }: Fixture, rect?: Rect): FixtureComparison {
  const r = renderer();
  r.setDocument(doc, buffers);
  const gpu = r.readComposite(rect);
  const cpu = compositeDocument(doc, buffers, { rect }).toStraightRgba8();
  return {
    width: rect?.width ?? doc.width,
    height: rect?.height ?? doc.height,
    gpu: Array.from(gpu),
    cpu: Array.from(cpu),
    floatFallback: r.floatFallback,
  };
}

/** All mask/opacity extremes per type, plus intermediate blending and control endpoints. */
export function compareExtendedFixtures(
  type: ExtendedAdjustmentType,
): { label: string; result: FixtureComparison }[] {
  const maximum = EXTENDED_ADJUSTMENT_CASES[type].adjustment;
  const cases: [string, Fixture][] = [
    ['default', fixture(type, defaultExtendedAdjustment(type))],
    ['maximum', fixture(type, maximum)],
    [
      'partial mask with blend mode',
      fixture(type, maximum, {
        blendMode: 'difference',
        opacity: 0.55,
        mask: { enabled: true, buffer: 'gradient-mask' },
      }),
    ],
  ];
  if (
    maximum.type === 'contrast' ||
    maximum.type === 'shadows' ||
    maximum.type === 'highlights' ||
    maximum.type === 'tint' ||
    maximum.type === 'warmth'
  ) {
    cases.push([
      'negative extreme',
      fixture(type, { type: maximum.type, params: { amount: -100 } }),
    ]);
  }
  if (maximum.type === 'splitTone') {
    cases.push([
      'fractional hues',
      fixture(type, {
        type: 'splitTone',
        params: { shadowHue: 311.5, shadowAmount: 45, highlightHue: 189.25, highlightAmount: 72 },
      }),
    ]);
  }
  for (const opacity of [0, 1]) {
    for (const buffer of ['zero-mask', 'full-mask']) {
      cases.push([
        `opacity ${opacity}, ${buffer}`,
        fixture(type, maximum, {
          opacity,
          mask: { buffer, enabled: true },
        }),
      ]);
    }
  }
  return cases.map(([label, value]) => ({ label, result: compare(value) }));
}
