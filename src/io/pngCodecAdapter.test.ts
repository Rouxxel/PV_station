import { describe, expect, it } from 'vitest';
import { encodePng } from './imageCodec';
import { decodeSimplePng, encodeGrayPng, pngCodec } from './pngCodecAdapter';
import { crc32 } from './ppiMetadata';

/** Rewrites IHDR byte `index` (0-based inside the chunk data) and fixes the chunk CRC. */
function patchHeader(png: Uint8Array, index: number, value: number): Uint8Array {
  const out = png.slice();
  out[16 + index] = value;
  new DataView(out.buffer).setUint32(29, crc32(out, 12, 29));
  return out;
}

function ramp(length: number, step: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * step + (i >> 3) * 17) & 0xff);
}

describe('greyscale PNG', () => {
  it('round-trips every byte value exactly', () => {
    const width = 37;
    const height = 9;
    const pixels = ramp(width * height, 7);
    const png = encodeGrayPng(pixels, width, height);
    expect(png[25]).toBe(0); // IHDR colour type: greyscale
    const decoded = decodeSimplePng(png);
    expect(decoded).toMatchObject({ width, height, kind: 'alpha8' });
    expect(Array.from(decoded!.pixels)).toEqual(Array.from(pixels));
  });

  it('rejects sizes that do not match the data', () => {
    expect(() => encodeGrayPng(new Uint8Array(5), 2, 2)).toThrow(RangeError);
    expect(() => encodeGrayPng(new Uint8Array(0), 0, 1)).toThrow(RangeError);
  });
});

describe('decodeSimplePng', () => {
  it('reads the RGBA encoder output exactly, including partial alpha', () => {
    const width = 5;
    const height = 4;
    const pixels = new Uint8ClampedArray(ramp(width * height * 4, 29));
    const decoded = decodeSimplePng(encodePng(pixels, width, height));
    expect(decoded).toMatchObject({ width, height, kind: 'rgba8' });
    expect(decoded!.pixels).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(decoded!.pixels)).toEqual(Array.from(pixels));
  });

  it('returns null for PNG flavours it does not handle', () => {
    const png = encodeGrayPng(new Uint8Array([1, 2]), 2, 1);
    expect(decodeSimplePng(patchHeader(png, 8, 16))).toBeNull(); // 16-bit
    expect(decodeSimplePng(patchHeader(png, 9, 2))).toBeNull(); // RGB
    expect(decodeSimplePng(patchHeader(png, 12, 1))).toBeNull(); // interlaced
  });

  it('throws when a chunk CRC does not match', () => {
    const png = encodeGrayPng(new Uint8Array([1, 2]), 2, 1);
    const broken = png.slice();
    broken[24] = 16;
    expect(() => decodeSimplePng(broken)).toThrow(/CRC/);
  });

  it('throws on bytes that are not a PNG or are damaged', () => {
    expect(() => decodeSimplePng(new Uint8Array([1, 2, 3]))).toThrow();
    const png = encodeGrayPng(new Uint8Array([1, 2, 3, 4]), 2, 2);
    expect(() => decodeSimplePng(png.slice(0, png.length - 14))).toThrow();
  });
});

describe('pngCodec', () => {
  it('encodes masks as grey and layers as RGBA, and decodes both back', async () => {
    const mask = Uint8Array.from([0, 1, 127, 128, 254, 255]);
    const grey = await pngCodec.decode(await pngCodec.encodeGray(mask, 3, 2));
    expect(grey.kind).toBe('alpha8');
    expect(Array.from(grey.pixels)).toEqual(Array.from(mask));

    const rgba = new Uint8ClampedArray([10, 20, 30, 1, 200, 100, 50, 128]);
    const color = await pngCodec.decode(await pngCodec.encodeRgba(rgba, 2, 1));
    expect(color.kind).toBe('rgba8');
    expect(Array.from(color.pixels)).toEqual(Array.from(rgba));
  });
});
