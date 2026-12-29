import { describe, expect, it } from 'vitest';
import { EXTENDED_ADJUSTMENT_CASES } from '../../test/fixtures/adjustments/extendedCases';
import {
  adjustExtendedBlock,
  defaultExtendedAdjustment,
  prepareExtendedAdjustment,
  type ExtendedAdjustment,
  type ExtendedAdjustmentType,
  type MutableRgb,
} from './extended';

const types = Object.keys(EXTENDED_ADJUSTMENT_CASES) as ExtendedAdjustmentType[];

describe('extended adjustment CPU reference', () => {
  it.each(types)('%s has an identity default and matches the RGBA8 fixture', (type) => {
    const { adjustment, width, input, expected } = EXTENDED_ADJUSTMENT_CASES[type];
    const rgba = new Uint8Array(input);

    const identity = adjustExtendedBlock(rgba, width, defaultExtendedAdjustment(type));
    expect(identity).not.toBe(rgba);
    expect(Array.from(identity)).toEqual(input);
    expect(Array.from(adjustExtendedBlock(rgba, width, adjustment))).toEqual(expected);
    expect(Array.from(rgba)).toEqual(input);
  });

  const negativeCases = [
    [{ type: 'contrast', params: { amount: -100 } }, [0, 63, 255, 17], [128, 128, 128, 17]],
    [{ type: 'highlights', params: { amount: -100 } }, [204, 204, 204, 17], [165, 165, 165, 17]],
    [{ type: 'shadows', params: { amount: -100 } }, [51, 51, 51, 17], [41, 41, 41, 17]],
    [{ type: 'warmth', params: { amount: -100 } }, [128, 128, 128, 17], [90, 136, 166, 17]],
    [{ type: 'tint', params: { amount: -100 } }, [128, 128, 128, 17], [90, 143, 90, 17]],
  ] as const satisfies readonly (readonly [
    ExtendedAdjustment,
    readonly number[],
    readonly number[],
  ])[];

  it.each(negativeCases)('applies the negative extrema for %o', (adjustment, input, expected) => {
    expect(Array.from(adjustExtendedBlock(new Uint8ClampedArray(input), 1, adjustment))).toEqual(
      expected,
    );
  });

  it('boosts modest midtone chroma deterministically and keeps saturated colors in gamut', () => {
    const lux = prepareExtendedAdjustment({ type: 'lux', params: { amount: 100 } });
    const rgb: MutableRgb = [0, 0, 0];
    lux(120, 100, 80, 0.5, 0.5, rgb);
    expect(rgb[0] - rgb[2]).toBeGreaterThan(40);
    expect(rgb[0] - rgb[1]).toBeCloseTo(rgb[1] - rgb[2]);
    const first = [...rgb];

    lux(255, 0, 0, 0.5, 0.5, rgb);
    expect(rgb[0]).toBeCloseTo(255);
    expect(rgb[1]).toBeGreaterThan(0);
    expect(rgb[1]).toBeCloseTo(rgb[2]);

    lux(120, 100, 80, 0.5, 0.5, rgb);
    expect(rgb).toEqual(first);
  });

  it('applies Split Tone controls independently and wraps hue by one revolution', () => {
    const pixel = new Uint8Array([85, 85, 85, 56]);
    const redShadows: ExtendedAdjustment = {
      type: 'splitTone',
      params: { shadowHue: 360, shadowAmount: 100, highlightHue: 240, highlightAmount: 0 },
    };
    const blueHighlights: ExtendedAdjustment = {
      type: 'splitTone',
      params: { shadowHue: 0, shadowAmount: 0, highlightHue: 240, highlightAmount: 100 },
    };
    expect(Array.from(adjustExtendedBlock(pixel, 1, redShadows))).toEqual([115, 77, 77, 56]);
    expect(Array.from(adjustExtendedBlock(pixel, 1, blueHighlights))).toEqual([84, 84, 103, 56]);
  });

  it('uses symmetric pixel centers in both axes and reaches full strength outside the ellipse', () => {
    const { adjustment, input, expected } = EXTENDED_ADJUSTMENT_CASES.vignette;
    expect(Array.from(adjustExtendedBlock(new Uint8Array(input), 1, adjustment))).toEqual(expected);

    const kernel = prepareExtendedAdjustment(adjustment);
    const rgb: MutableRgb = [0, 0, 0];
    kernel(170, 85, 42, 0, 0, rgb);
    expect(rgb).toEqual([0, 0, 0]);
    kernel(170, 85, 42, 0.5, 0.5, rgb);
    expect(rgb).toEqual([170, 85, 42]);
  });

  it('accepts empty blocks and rejects incomplete rows or invalid widths', () => {
    const adjustment = defaultExtendedAdjustment('vignette');
    expect(adjustExtendedBlock(new Uint8Array(), 1, adjustment)).toHaveLength(0);
    expect(() => adjustExtendedBlock(new Uint8Array(3), 1, adjustment)).toThrow(RangeError);
    expect(() => adjustExtendedBlock(new Uint8Array(12), 2, adjustment)).toThrow(RangeError);
    for (const width of [0, -1, 1.5, Infinity]) {
      expect(() => adjustExtendedBlock(new Uint8Array(4), width, adjustment)).toThrow(RangeError);
    }
  });
});
