import { describe, expect, it } from 'vitest';
import {
  applyCurves,
  applyExposure,
  applyHsl,
  applyLevels,
  adjustBlock,
  hslRangeWeight,
} from './reference';
import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
  type CurvePoint,
  type CurvesParams,
  type HslParams,
  type LevelsChannel,
  type LevelsParams,
} from './types';
import type { CoreAdjustmentParams } from '../document/types';

// 17 evenly spaced integer sample values in 0..255 → 17³ = 4913 grid combinations.
const GRID = Array.from({ length: 17 }, (_, i) => Math.round((i * 255) / 16));
expect(GRID[0]).toBe(0);
expect(GRID[16]).toBe(255);

function* gridPixels(): Generator<[number, number, number]> {
  for (const r of GRID) for (const g of GRID) for (const b of GRID) yield [r, g, b];
}

function gridBlock(): Uint8ClampedArray {
  const block = new Uint8ClampedArray(4913 * 4);
  let i = 0;
  for (const [r, g, b] of gridPixels()) {
    block[i] = r;
    block[i + 1] = g;
    block[i + 2] = b;
    block[i + 3] = 200; // fixed non-trivial alpha; must pass through untouched
    i += 4;
  }
  return block;
}

function expectFiniteClamped(rgb: readonly [number, number, number]): void {
  for (const v of rgb) {
    expect(Number.isFinite(v)).toBe(true);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(255);
  }
}

describe('defaults are exact identity transforms', () => {
  it('HSL identity on the 17³ grid', () => {
    const params = defaultHslParams();
    for (const [r, g, b] of gridPixels()) {
      const out = applyHsl(r, g, b, params);
      expect(out[0]).toBeCloseTo(r, 9);
      expect(out[1]).toBeCloseTo(g, 9);
      expect(out[2]).toBeCloseTo(b, 9);
    }
  });

  it('Levels identity on the 17³ grid', () => {
    const params = defaultLevelsParams();
    for (const [r, g, b] of gridPixels()) {
      const out = applyLevels(r, g, b, params);
      expect(out[0]).toBeCloseTo(r, 9);
      expect(out[1]).toBeCloseTo(g, 9);
      expect(out[2]).toBeCloseTo(b, 9);
    }
  });

  it('Curves identity on the 17³ grid (byte-exact through the LUTs)', () => {
    const params = defaultCurvesParams();
    for (const [r, g, b] of gridPixels()) {
      expect(applyCurves(r, g, b, params)).toEqual([r, g, b]);
    }
  });

  it('Exposure identity on the 17³ grid', () => {
    const params = defaultExposureParams();
    for (const [r, g, b] of gridPixels()) {
      const out = applyExposure(r, g, b, params);
      expect(out[0]).toBeCloseTo(r, 9);
      expect(out[1]).toBeCloseTo(g, 9);
      expect(out[2]).toBeCloseTo(b, 9);
    }
  });

  it.each([
    [{ type: 'hsl', params: defaultHslParams() } as CoreAdjustmentParams, 'hsl'],
    [{ type: 'levels', params: defaultLevelsParams() } as CoreAdjustmentParams, 'levels'],
    [{ type: 'curves', params: defaultCurvesParams() } as CoreAdjustmentParams, 'curves'],
    [{ type: 'exposure', params: defaultExposureParams() } as CoreAdjustmentParams, 'exposure'],
  ])('adjustBlock with default %s params reproduces the input bytes exactly', (adjustment) => {
    const block = gridBlock();
    const out = adjustBlock(block, adjustment);
    expect(Array.from(out)).toEqual(Array.from(block));
  });
});

describe('adjustBlock', () => {
  it('never mutates its input and returns a new array', () => {
    const block = new Uint8ClampedArray([10, 20, 30, 40, 50, 60, 70, 80]);
    const before = Array.from(block);
    const out = adjustBlock(block, { type: 'hsl', params: defaultHslParams() });
    expect(Array.from(block)).toEqual(before);
    expect(out).not.toBe(block);
  });

  it('copies alpha verbatim even under a strong adjustment', () => {
    const params = defaultExposureParams();
    params.exposure = 5;
    const block = new Uint8ClampedArray([10, 200, 30, 0, 255, 60, 70, 1, 90, 100, 110, 254]);
    const out = adjustBlock(block, { type: 'exposure', params });
    expect(out[3]).toBe(0);
    expect(out[7]).toBe(1);
    expect(out[11]).toBe(254);
  });

  it('rejects blocks whose length is not a multiple of 4', () => {
    expect(() =>
      adjustBlock(new Uint8ClampedArray(5), { type: 'hsl', params: defaultHslParams() }),
    ).toThrow(RangeError);
  });

  it('rounds half up, not half to even', () => {
    // Master pass: input 64 with inBlack 0 / inWhite 128 gives t = 0.5 exactly (the span is a
    // power of two, so the division is exact); outWhite 253 then yields 0.5·253 = 126.5 in
    // exact binary float arithmetic. The identity channel passes reproduce it exactly
    // (verified: fl(fl(126.5/255)·255) === 126.5). Half up rounds to 127; Uint8ClampedArray
    // assignment would round half to even, giving 126.
    const params = defaultLevelsParams();
    params.rgb = { inBlack: 0, inWhite: 128, gamma: 1, outBlack: 0, outWhite: 253 };
    const out = adjustBlock(new Uint8ClampedArray([64, 64, 64, 255]), { type: 'levels', params });
    expect(applyLevels(64, 64, 64, params)[0]).toBe(126.5);
    expect(out[0]).toBe(127);
  });
});

describe('HSL maths', () => {
  it('rotates pure red to pure green at master hue +120', () => {
    const params = defaultHslParams();
    params.master.hue = 120;
    const out = applyHsl(255, 0, 0, params);
    expect(out[0]).toBeCloseTo(0, 9);
    expect(out[1]).toBeCloseTo(255, 9);
    expect(out[2]).toBeCloseTo(0, 9);
  });

  it('wraps hue rotations around the circle', () => {
    const params = defaultHslParams();
    params.master.hue = -120; // red → blue
    const out = applyHsl(255, 0, 0, params);
    expect(out[0]).toBeCloseTo(0, 9);
    expect(out[1]).toBeCloseTo(0, 9);
    expect(out[2]).toBeCloseTo(255, 9);
  });

  it('saturation −100 makes every pixel grey', () => {
    const params = defaultHslParams();
    params.master.saturation = -100;
    const out = applyHsl(200, 40, 90, params);
    expect(out[0]).toBeCloseTo(out[1], 9);
    expect(out[1]).toBeCloseTo(out[2], 9);
  });

  it('lightness −100 makes black, extreme positive clamps into white', () => {
    const params = defaultHslParams();
    params.master.lightness = -100;
    expect(applyHsl(200, 40, 90, params)).toEqual([0, 0, 0]);
    params.master.lightness = 100;
    const bright = applyHsl(200, 200, 200, params); // L=0.784 · 2 → clamped to 1 → white
    expect(bright[0]).toBeCloseTo(255, 9);
    expect(bright[1]).toBeCloseTo(255, 9);
    expect(bright[2]).toBeCloseTo(255, 9);
  });

  it('combined master and range saturation shifts never produce a negative scale factor', () => {
    const params = defaultHslParams();
    params.master.saturation = -100;
    params.ranges.reds.saturation = -100; // total −200 on reds
    expectFiniteClamped(applyHsl(255, 0, 0, params));
  });
});

describe('HSL per-hue ranges', () => {
  it('the weight trapezoid is exact at its key distances', () => {
    expect(hslRangeWeight(0, 0)).toBe(1);
    expect(hslRangeWeight(15, 0)).toBe(1);
    expect(hslRangeWeight(30, 0)).toBeCloseTo(0.5, 12);
    expect(hslRangeWeight(45, 0)).toBe(0);
    expect(hslRangeWeight(60, 0)).toBe(0);
    // Angular distance wraps around the circle.
    expect(hslRangeWeight(359, 0)).toBe(1);
    expect(hslRangeWeight(180, 0)).toBe(0);
  });

  function redsOnly(params: HslParams): HslParams {
    params.master = { hue: 0, saturation: 0, lightness: 0 };
    return params;
  }

  it('a reds-only hue shift changes a red pixel and leaves a cyan pixel unchanged', () => {
    const params = redsOnly(defaultHslParams());
    params.ranges.reds.hue = 60;

    // Hue 0 rotated by +60 becomes hue 60: pure yellow (255, 255, 0) — the pixel changed.
    const red = applyHsl(255, 0, 0, params);
    expect(Math.round(red[0])).toBe(255);
    expect(Math.round(red[1])).toBe(255);
    expect(Math.round(red[2])).toBe(0);

    const cyan = applyHsl(0, 255, 255, params);
    expect(Math.round(cyan[0])).toBe(0);
    expect(Math.round(cyan[1])).toBe(255);
    expect(Math.round(cyan[2])).toBe(255);
  });

  it('every range only affects hues inside its own trapezoid', () => {
    const rangeHues: [keyof HslParams['ranges'], number][] = [
      ['reds', 0],
      ['yellows', 60],
      ['greens', 120],
      ['cyans', 180],
      ['blues', 240],
      ['magentas', 300],
    ];
    for (const [name, center] of rangeHues) {
      const params = redsOnly(defaultHslParams());
      (Object.keys(params.ranges) as (keyof HslParams['ranges'])[]).forEach((key) => {
        params.ranges[key] = { hue: 0, saturation: 0, lightness: 0 };
      });
      params.ranges[name].saturation = -100;
      // A pixel exactly on the opposite hue (distance 180) must be untouched.
      const oppositeHue = (center + 180) % 360;
      const opposite = hslPixel(oppositeHue);
      const out = applyHsl(opposite[0], opposite[1], opposite[2], params);
      expect(Math.round(out[0])).toBe(Math.round(opposite[0]));
      expect(Math.round(out[1])).toBe(Math.round(opposite[1]));
      expect(Math.round(out[2])).toBe(Math.round(opposite[2]));
    }
  });

  it('falloff is smooth: a hue at the falloff midpoint changes half as much as at the center', () => {
    const params = redsOnly(defaultHslParams());
    params.ranges.reds.saturation = -100;
    // Hue 30 sits at the midpoint of the reds falloff (weight 0.5): the effective saturation
    // scale is 1 + 0.5·(−100)/100 = 0.5. Hue 0 has weight 1 → scale 0 → pure grey.
    const mid = applyHsl(...hslPixel(30), params);
    const center = applyHsl(...hslPixel(0), params);
    expect(center[0]).toBeCloseTo(center[1], 9); // grey
    expect(mid[0]).toBeGreaterThan(mid[1]); // still red-ish, but desaturated
    // At weight 0.5 the saturation halves, so the chroma (max − min) roughly halves too.
    const [r, g, b] = hslPixel(30);
    const chromaIn = Math.max(r, g, b) - Math.min(r, g, b);
    const chromaOut = Math.max(...mid) - Math.min(...mid);
    expect(chromaOut / chromaIn).toBeCloseTo(0.5, 1);
  });
});

/** Fully saturated, mid-lightness pixel of the given hue in degrees (floats in 0..255). */
function hslPixel(hue: number): [number, number, number] {
  const sector = hue / 60;
  const x = 1 - Math.abs((sector % 2) - 1);
  let rgb: [number, number, number];
  if (sector < 1) rgb = [1, x, 0];
  else if (sector < 2) rgb = [x, 1, 0];
  else if (sector < 3) rgb = [0, 1, x];
  else if (sector < 4) rgb = [0, x, 1];
  else if (sector < 5) rgb = [x, 0, 1];
  else rgb = [1, 0, x];
  return [rgb[0] * 255, rgb[1] * 255, rgb[2] * 255];
}

describe('Levels maths', () => {
  function channel(overrides: Partial<LevelsChannel>): LevelsChannel {
    return { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 0, outWhite: 255, ...overrides };
  }

  function paramsWithRgb(ch: LevelsChannel): LevelsParams {
    const params = defaultLevelsParams();
    params.rgb = ch;
    return params;
  }

  it('outBlack/outWhite inversion maps v to 255 − v exactly', () => {
    const params = paramsWithRgb(channel({ outBlack: 255, outWhite: 0 }));
    expect(applyLevels(0, 128, 255, params)).toEqual([255, 127, 0]);
  });

  it('input black/white remap clips below black and above white', () => {
    const params = paramsWithRgb(channel({ inBlack: 100, inWhite: 200 }));
    expect(applyLevels(50, 100, 200, params)).toEqual([0, 0, 255]);
    expect(applyLevels(255, 150, 100, params)[0]).toBe(255);
  });

  it('gamma > 1 brightens midtones via t^(1/gamma)', () => {
    const params = paramsWithRgb(channel({ gamma: 2 }));
    const out = applyLevels(63.75, 63.75, 63.75, params); // t = 0.25 → 0.25^0.5 = 0.5
    expect(out[0]).toBeCloseTo(127.5, 9);
  });

  it('per-channel passes apply after the master pass', () => {
    const params = paramsWithRgb(channel({ inBlack: 0, inWhite: 128 })); // master: v/128 remap
    params.r = channel({ outBlack: 255, outWhite: 0 }); // red inverted afterwards
    const identity = applyLevels(0, 0, 0, params);
    expect(identity[1]).toBe(0);
    // red: master maps 0 → 0, then channel inversion maps 0 → 255.
    expect(identity[0]).toBe(255);
  });

  it('inWhite == inBlack degenerates to a finite step instead of dividing by zero', () => {
    const params = paramsWithRgb(channel({ inBlack: 100, inWhite: 100 }));
    expectFiniteClamped(applyLevels(100, 101, 99, params));
    expect(applyLevels(100, 100, 100, params)[0]).toBe(0);
    expect(applyLevels(101, 101, 101, params)[0]).toBe(255);
  });
});

describe('Curves maths', () => {
  function paramsWith(overrides: Partial<CurvesParams>): CurvesParams {
    const params = defaultCurvesParams();
    return { ...params, ...overrides };
  }

  function linear(points: readonly [number, number][]): CurvePoint[] {
    return points.map(([x, y]) => ({ x, y }));
  }

  it('the master curve applies before the per-channel curves', () => {
    const params = paramsWith({
      rgb: linear([
        [0, 0],
        [255, 128],
      ]), // halves: 255 → 128
      r: linear([
        [0, 0],
        [255, 128],
      ]), // halves again: 128 → round(128·128/255) = 64
    });
    const out = applyCurves(255, 255, 255, params);
    expect(out[0]).toBe(64);
    expect(out[1]).toBe(128); // green only sees the master
    expect(out[2]).toBe(128);
  });

  it('all-zero curves produce zero, all-255 curves produce 255', () => {
    const zero = linear([
      [0, 0],
      [128, 0],
      [255, 0],
    ]);
    const full = linear([
      [0, 255],
      [128, 255],
      [255, 255],
    ]);
    const params = paramsWith({ rgb: zero, r: zero, g: zero, b: zero });
    expect(applyCurves(10, 128, 250, params)).toEqual([0, 0, 0]);
    const paramsFull = paramsWith({ rgb: full, r: full, g: full, b: full });
    expect(applyCurves(10, 128, 250, paramsFull)).toEqual([255, 255, 255]);
  });

  it('invalid control points throw from the per-pixel function too', () => {
    const params = paramsWith({ rgb: linear([[0, 0]]) });
    expect(() => applyCurves(0, 0, 0, params)).toThrow(RangeError);
  });
});

describe('Exposure maths', () => {
  it('exposure +1 EV doubles the normalized value', () => {
    const params = defaultExposureParams();
    params.exposure = 1;
    expect(applyExposure(64, 32, 16, params)[0]).toBeCloseTo(128, 9);
  });

  it('offset is added after the gain multiplication', () => {
    const params = defaultExposureParams();
    params.exposure = 1;
    params.offset = 0.1; // (64/255)·2 + 0.1 → ·255 = 153.5 · … exact: 64·2 + 25.5
    expect(applyExposure(64, 0, 0, params)[0]).toBeCloseTo(153.5, 9);
  });

  it('gamma applies on the gained result as x^(1/gamma)', () => {
    const params = defaultExposureParams();
    params.gamma = 2; // x = 0.25 → 0.25^0.5 = 0.5 → 127.5
    expect(applyExposure(63.75, 0, 0, params)[0]).toBeCloseTo(127.5, 9);
  });

  it('negative offsets clamp before the fractional power instead of producing NaN', () => {
    const params = defaultExposureParams();
    params.offset = -0.5;
    params.gamma = 0.5; // fractional power of what would be a negative base
    const out = applyExposure(10, 128, 250, params);
    expectFiniteClamped(out);
    expect(out[0]).toBe(0);
  });
});

describe('extreme fixtures stay finite and clamped', () => {
  const samples: [number, number, number][] = [
    [0, 0, 0],
    [255, 255, 255],
    [1, 128, 254],
    [255, 0, 128],
  ];

  it('Levels with inBlack = inWhite − 1 and extreme gammas', () => {
    for (const gamma of [0.1, 1, 9.99]) {
      const params = defaultLevelsParams();
      params.rgb = { inBlack: 254, inWhite: 255, gamma, outBlack: 255, outWhite: 0 };
      for (const [r, g, b] of samples) {
        expectFiniteClamped(applyLevels(r, g, b, params));
      }
    }
  });

  it('Exposure at ±20 EV with extreme offsets and gammas', () => {
    for (const exposure of [-20, 20]) {
      for (const offset of [-0.5, 0.5]) {
        for (const gamma of [0.01, 9.99]) {
          const params = { exposure, offset, gamma };
          for (const [r, g, b] of samples) {
            expectFiniteClamped(applyExposure(r, g, b, params));
          }
        }
      }
    }
  });

  it('Curves with all points at 0 or 255 through adjustBlock', () => {
    const zero = [
      { x: 0, y: 0 },
      { x: 255, y: 0 },
    ];
    const params = defaultCurvesParams();
    params.rgb = zero;
    params.r = zero;
    params.g = zero;
    params.b = zero;
    const block = new Uint8ClampedArray([10, 128, 250, 255]);
    expect(Array.from(adjustBlock(block, { type: 'curves', params }))).toEqual([0, 0, 0, 255]);
  });

  it('HSL at the parameter extremes', () => {
    const params = defaultHslParams();
    params.master = { hue: 180, saturation: 100, lightness: 100 };
    for (const range of Object.values(params.ranges)) {
      range.hue = -180;
      range.saturation = -100;
      range.lightness = -100;
    }
    for (const [r, g, b] of samples) {
      expectFiniteClamped(applyHsl(r, g, b, params));
    }
  });
});
