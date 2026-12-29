import { describe, expect, it, vi } from 'vitest';
import { toStraightRgba8 } from '../../core/compositing/reference';
import {
  TexturePool,
  premultiplyToHalf,
  toHalfBits,
  unpremultiplyBytes,
  unpremultiplyFloats,
} from './textures';

describe('premultiplyToHalf', () => {
  it('keeps the exact half-float bits for all colour and alpha byte combinations', () => {
    // Exercise views with a nonzero byte offset, including zero and full alpha.
    const rgba = new Uint8Array(1 + 256 * 256 * 4).subarray(1);
    const expected = new Uint16Array(rgba.length);
    for (let a = 0; a < 256; a++) {
      for (let c = 0; c < 256; c++) {
        const i = (a * 256 + c) * 4;
        rgba.set([c, 255 - c, (c + 128) % 256, a], i);
        expected[i] = toHalfBits((rgba[i]! * a) / (255 * 255));
        expected[i + 1] = toHalfBits((rgba[i + 1]! * a) / (255 * 255));
        expected[i + 2] = toHalfBits((rgba[i + 2]! * a) / (255 * 255));
        expected[i + 3] = toHalfBits(a / 255);
      }
    }
    expect(premultiplyToHalf(rgba)).toEqual(expected);
    expect(premultiplyToHalf(new Uint8ClampedArray(rgba))).toEqual(expected);
  });
});

describe('TexturePool RGBA16F uploads', () => {
  it('writes consecutive bands with the correct pixel rows, including the short final band', () => {
    const width = 4096;
    const height = 67;
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const pixel = [y + 1, 255 - y, y * 3, 255 - y * 2];
      for (let x = 0; x < width; x++) pixels.set(pixel, (y * width + x) * 4);
    }
    const bands: { y: number; height: number; samples: number[] }[] = [];
    const gl = {
      bindTexture: vi.fn(),
      pixelStorei: vi.fn(),
      texSubImage2D: vi.fn(
        (
          _target: number,
          _level: number,
          _x: number,
          y: number,
          _width: number,
          bandHeight: number,
          _format: number,
          _type: number,
          data: Uint16Array,
        ) => {
          const samples = Array.from({ length: bandHeight }, (_, i) => {
            const lastPixel = ((i + 1) * width - 1) * 4;
            return Array.from(data.subarray(lastPixel, lastPixel + 4));
          }).flat();
          bands.push({ y, height: bandHeight, samples });
        },
      ),
    } as unknown as WebGL2RenderingContext;
    const pool = new TexturePool(gl, {
      webgl2: true,
      floatRenderTargets: true,
      maxTextureSize: width,
      maxRenderbufferSize: width,
    });
    vi.spyOn(pool, 'acquire').mockReturnValue({
      texture: {} as WebGLTexture,
      framebuffer: {} as WebGLFramebuffer,
      requestedFormat: 'rgba16f',
      format: 'rgba16f',
      width,
      height,
    });

    pool.upload(pixels, width, height);

    expect(bands.length).toBeGreaterThan(1);
    let nextRow = 0;
    for (const band of bands) {
      expect(band.y).toBe(nextRow);
      const rows = Array.from({ length: band.height }, (_, i) => {
        const source = (nextRow + i) * width * 4;
        return Array.from(premultiplyToHalf(pixels.subarray(source, source + 4)));
      }).flat();
      expect(band.samples).toEqual(rows);
      nextRow += band.height;
    }
    expect(nextRow).toBe(height);
    expect(bands.at(-1)!.height).toBeLessThan(bands[0]!.height);
  });
});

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
