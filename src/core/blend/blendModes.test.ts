import { describe, expect, it } from 'vitest';
import type { BlendMode } from '../document/types';
import { BLEND_FUNCTIONS, blendChannel, blendRgb } from './blendModes';

const ALL_MODES: BlendMode[] = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'soft-light',
  'hard-light',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'difference',
  'exclusion',
];

/** [cb, cs, expected] triples computed by hand from the W3C formulas. */
const CASES: Record<BlendMode, [number, number, number][]> = {
  normal: [
    [0.2, 0.7, 0.7],
    [1, 0, 0],
    [0, 1, 1],
    [0.5, 0.5, 0.5],
  ],
  multiply: [
    [0.5, 0.5, 0.25],
    [1, 0.3, 0.3],
    [0, 0.8, 0],
    [0.4, 1, 0.4],
  ],
  screen: [
    [0.5, 0.5, 0.75],
    [0, 0.3, 0.3],
    [1, 0.2, 1],
    [0.4, 0, 0.4],
  ],
  overlay: [
    // cb <= 0.5: multiply(cs, 2cb)
    [0.25, 0.5, 0.25],
    [0.5, 0.2, 0.2],
    // cb > 0.5: screen(cs, 2cb - 1)
    [0.75, 0.5, 0.75],
    [0, 0.7, 0],
    [1, 0.3, 1],
  ],
  'soft-light': [
    // cs <= 0.5: cb - (1 - 2cs)·cb·(1 - cb)
    [0.5, 0.25, 0.375],
    [0.5, 0, 0.25],
    [0.3, 0.5, 0.3],
    [1, 0, 1],
    [0, 0, 0],
    // cs > 0.5, cb > 0.25: D(cb) = sqrt(cb)
    [0.64, 1, 0.8],
    [0.5, 0.75, 0.5 + 0.5 * (Math.SQRT1_2 - 0.5)],
    [1, 1, 1],
    // cs > 0.5, cb <= 0.25: D(cb) = ((16cb - 12)cb + 4)cb
    [0.25, 1, 0.5],
    [0.125, 0.75, 0.234375],
    [0, 1, 0],
  ],
  'hard-light': [
    // cs <= 0.5: multiply(cb, 2cs)
    [0.5, 0.25, 0.25],
    [0.4, 0.5, 0.4],
    [0.4, 0, 0],
    // cs > 0.5: screen(cb, 2cs - 1)
    [0.5, 0.75, 0.75],
    [0.4, 1, 1],
  ],
  darken: [
    [0.3, 0.6, 0.3],
    [0.6, 0.3, 0.3],
    [0, 1, 0],
    [0.5, 0.5, 0.5],
  ],
  lighten: [
    [0.3, 0.6, 0.6],
    [0.6, 0.3, 0.6],
    [0, 1, 1],
    [0.5, 0.5, 0.5],
  ],
  'color-dodge': [
    // cb == 0 → 0 takes precedence over cs == 1
    [0, 1, 0],
    [0, 0.5, 0],
    // cs == 1 → 1
    [0.5, 1, 1],
    // min(1, cb / (1 - cs))
    [0.25, 0.5, 0.5],
    [0.6, 0.5, 1],
    [1, 0, 1],
    [0.3, 0, 0.3],
  ],
  'color-burn': [
    // cb == 1 → 1 takes precedence over cs == 0
    [1, 0, 1],
    [1, 0.5, 1],
    // cs == 0 → 0
    [0.5, 0, 0],
    // 1 - min(1, (1 - cb) / cs)
    [0.75, 0.5, 0.5],
    [0.25, 0.5, 0],
    [0, 1, 0],
    [0.6, 1, 0.6],
  ],
  difference: [
    [0.2, 0.7, 0.5],
    [0.7, 0.2, 0.5],
    [1, 0, 1],
    [0.5, 0.5, 0],
  ],
  exclusion: [
    [0.5, 0.5, 0.5],
    [1, 1, 0],
    [1, 0, 1],
    [0, 0, 0],
    [0.2, 0.7, 0.62],
  ],
};

describe('BLEND_FUNCTIONS', () => {
  it('has exactly one function per blend mode', () => {
    expect(Object.keys(BLEND_FUNCTIONS).sort()).toEqual([...ALL_MODES].sort());
  });
});

describe('blendChannel', () => {
  for (const mode of ALL_MODES) {
    describe(mode, () => {
      it.each(CASES[mode])('B(%f, %f) = %f', (cb, cs, expected) => {
        expect(blendChannel(mode, cb, cs)).toBeCloseTo(expected, 12);
      });
    });
  }

  it('keeps every output within [0,1] for a grid sweep of inputs', () => {
    const steps = 255;
    for (const mode of ALL_MODES) {
      for (let i = 0; i <= steps; i++) {
        for (let j = 0; j <= steps; j++) {
          const out = blendChannel(mode, i / steps, j / steps);
          if (!(out >= 0 && out <= 1)) {
            throw new Error(`${mode}(${i}/${steps}, ${j}/${steps}) = ${out}`);
          }
        }
      }
    }
  });
});

describe('blendRgb', () => {
  it('applies the channel function to each channel independently', () => {
    expect(blendRgb('multiply', [0.5, 1, 0], [0.5, 0.3, 0.8])).toEqual([0.25, 0.3, 0]);
    const out = blendRgb('soft-light', [0.5, 0.64, 0.25], [0.25, 1, 1]);
    expect(out[0]).toBeCloseTo(0.375, 12);
    expect(out[1]).toBeCloseTo(0.8, 12);
    expect(out[2]).toBeCloseTo(0.5, 12);
  });

  it('matches blendChannel for every mode', () => {
    const cb = [0.1, 0.5, 0.9] as const;
    const cs = [0.8, 0.5, 0.2] as const;
    for (const mode of ALL_MODES) {
      expect(blendRgb(mode, cb, cs)).toEqual([
        blendChannel(mode, cb[0], cs[0]),
        blendChannel(mode, cb[1], cs[1]),
        blendChannel(mode, cb[2], cs[2]),
      ]);
    }
  });
});
