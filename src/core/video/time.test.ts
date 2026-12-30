import { describe, expect, it } from 'vitest';
import { compareToTick, convertTicks } from './time';

const SECONDS = { numerator: 1, denominator: 1 };
const MILLISECONDS = { numerator: 1, denominator: 1000 };

describe('convertTicks', () => {
  it('preserves exact fractional offsets at a rational frame rate', () => {
    const timeline = { numerator: 1001, denominator: 30_000 };
    expect(convertTicks(1, timeline, MILLISECONDS)).toEqual({ numerator: 1001, denominator: 30 });
    expect(convertTicks(30, timeline, MILLISECONDS)).toEqual({ numerator: 1001, denominator: 1 });
    expect(convertTicks(1001, MILLISECONDS, timeline)).toEqual({ numerator: 30, denominator: 1 });
  });

  it('handles a signed offset from a fractional source origin', () => {
    const origin = { numerator: 1, denominator: 3 };
    expect(convertTicks(-1, MILLISECONDS, MILLISECONDS, origin)).toEqual({
      numerator: -2,
      denominator: 3,
    });
    expect(convertTicks(-1, MILLISECONDS, MILLISECONDS, { numerator: 1, denominator: 1 })).toEqual({
      numerator: 0,
      denominator: 1,
    });
  });

  it('uses exact intermediate arithmetic when the reduced result fits', () => {
    const large = Number.MAX_SAFE_INTEGER;
    const rate = { numerator: large - 1, denominator: large };
    expect(convertTicks(large, rate, rate)).toEqual({ numerator: large, denominator: 1 });
  });

  it('rejects unsafe input, invalid time bases and unrepresentable results', () => {
    expect(() => convertTicks(0.5, SECONDS, SECONDS)).toThrow(RangeError);
    expect(() => convertTicks(Infinity, SECONDS, SECONDS)).toThrow(RangeError);
    expect(() => convertTicks(0, { numerator: 0, denominator: 1 }, SECONDS)).toThrow(RangeError);
    expect(() => convertTicks(0, SECONDS, { numerator: 1, denominator: -1 })).toThrow(RangeError);
    expect(() => convertTicks(Number.MAX_SAFE_INTEGER, SECONDS, MILLISECONDS)).toThrow(RangeError);
  });
});

describe('compareToTick', () => {
  it('distinguishes exact boundaries from adjacent fractional source ticks', () => {
    const large = Number.MAX_SAFE_INTEGER;
    expect(compareToTick({ numerator: large, denominator: large - 1 }, 1)).toBe(1);
    expect(compareToTick({ numerator: large - 1, denominator: large }, 1)).toBe(-1);
    expect(compareToTick({ numerator: -2, denominator: 2 }, -1)).toBe(0);
  });
});
