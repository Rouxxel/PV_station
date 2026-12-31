import { describe, expect, it } from 'vitest';
import { linearToSrgb, nv12ToSrgb, videoColorFromMediaFoundation, ycbcrToLinear } from './color';

describe('SDR source color', () => {
  it('distinguishes full and limited ramps and expands each range only once', () => {
    const limited = videoColorFromMediaFoundation(2, 1, 7);
    const full = videoColorFromMediaFoundation(1, 1, 7);
    const ramp = new Uint8Array([
      0, 16, 126, 235, 255, 16, 126, 235, 255, 255, 126, 16, 128, 128, 128, 128, 128, 128,
    ]);
    const luma = (pixels: Uint8ClampedArray) => Array.from(pixels).filter((_, i) => i % 4 === 0);
    expect(luma(nv12ToSrgb(ramp, 6, 2, limited)).slice(0, 5)).toEqual([0, 0, 128, 255, 255]);
    expect(luma(nv12ToSrgb(ramp, 6, 2, full)).slice(0, 5)).toEqual([0, 16, 126, 235, 255]);
  });

  it('applies the declared luma and chroma matrix with the selected transfer', () => {
    const bt709 = videoColorFromMediaFoundation(2, 1, 1);
    const bt601 = videoColorFromMediaFoundation(2, 2, 1);
    const signal = [100, 96, 190] as const;
    const rgb = ycbcrToLinear(...signal, bt709);
    const rgb601 = ycbcrToLinear(...signal, bt601);
    expect(rgb[0]).toBeCloseTo(0.819444, 5);
    expect(rgb[2]).toBeCloseTo(0.118474, 5);
    expect(rgb601[0]).toBeCloseTo(0.771615, 5);
    expect(rgb601[2]).toBeGreaterThan(rgb[2]);
  });

  it('uses Rec.709 for untagged video and converts to display sRGB through linear light', () => {
    const fallback = videoColorFromMediaFoundation(0, 0, 0);
    expect(fallback).toEqual({ range: 'limited', matrix: 'bt709', transfer: 'bt709' });
    const linear = ycbcrToLinear(126, 128, 128, fallback);
    expect(linear[0]).toBeCloseTo(0.2617, 3);
    expect(linearToSrgb(linear[0])).toBeCloseTo(0.5484, 3);
    expect(() => videoColorFromMediaFoundation(2, 1, 15)).toThrow('unsupported color metadata');
  });
});
