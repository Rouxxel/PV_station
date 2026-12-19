import { describe, expect, it } from 'vitest';
import { toStraightRgba8 } from '../../core/compositing/reference';
import { unpremultiplyBytes, unpremultiplyFloats } from './textures';

describe('unpremultiplyFloats', () => {
  it('drops the colour when the float alpha rounds to alpha byte 0', () => {
    // 0.001 * 255 = 0.255 rounds to 0, so the straight colour must be 0 as well.
    const out = unpremultiplyFloats([0.0008, 0.0005, 0.0002, 0.001]);
    expect(Array.from(out)).toEqual([0, 0, 0, 0]);
  });

  it('keeps the colour once the alpha rounds to 1 or more', () => {
    const a = 1 / 255;
    const out = unpremultiplyFloats([a, 0, a, a]);
    expect(Array.from(out)).toEqual([255, 0, 255, 1]);
    expect(Array.from(unpremultiplyFloats([0.25, 0.5, 0, 0.5]))).toEqual([128, 255, 0, 128]);
  });

  it('returns zeros for alpha 0 and negative alpha', () => {
    expect(Array.from(unpremultiplyFloats([0.3, 0.2, 0.1, 0]))).toEqual([0, 0, 0, 0]);
    expect(Array.from(unpremultiplyFloats([0.3, 0.2, 0.1, -0.5]))).toEqual([0, 0, 0, 0]);
  });
});

describe('unpremultiplyBytes', () => {
  it('drops the colour when the stored alpha is 0', () => {
    expect(Array.from(unpremultiplyBytes([10, 20, 30, 0]))).toEqual([0, 0, 0, 0]);
    // A fractional alpha below 0.5 is stored as 0, so its colour is dropped too.
    expect(Array.from(unpremultiplyBytes([10, 20, 30, 0.3]))).toEqual([0, 0, 0, 0]);
  });

  it('unpremultiplies by the stored alpha', () => {
    expect(Array.from(unpremultiplyBytes([64, 128, 0, 128]))).toEqual([128, 255, 0, 128]);
    expect(Array.from(unpremultiplyBytes([1, 0, 1, 1]))).toEqual([255, 0, 255, 1]);
  });
});

describe('readback parity with the CPU reference', () => {
  it('agrees with toStraightRgba8 around alpha byte 0 and 1', () => {
    const pixels = [
      0.0008, 0.0005, 0.0002, 0.001, 0.0015, 0.001, 0, 0.0019, 0.002, 0.001, 0.0005, 0.002, 0.3,
      0.2, 0.1, 0.5,
    ];
    expect(Array.from(unpremultiplyFloats(pixels))).toEqual(
      Array.from(toStraightRgba8(Float64Array.from(pixels))),
    );
    expect(Array.from(toStraightRgba8(Float64Array.from([0.0008, 0.0005, 0.0002, 0.001])))).toEqual(
      [0, 0, 0, 0],
    );
  });
});
