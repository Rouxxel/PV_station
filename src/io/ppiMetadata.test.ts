import { zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  crc32,
  getJpegPpi,
  getPngPpi,
  ppiToPixelsPerMetre,
  setJpegPpi,
  setPngPpi,
} from './ppiMetadata.ts';

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function chunk(type: string, data: Uint8Array | number[]): number[] {
  const body = new Uint8Array([...ascii(type), ...data]);
  return [...u32(body.length - 4), ...body, ...u32(crc32(body))];
}

/** A valid 2×1 RGBA8 PNG; `extra` chunks go between IHDR and IDAT. */
function pngFixture(extra: number[][] = []): Uint8Array {
  const ihdr = [...u32(2), ...u32(1), 8, 6, 0, 0, 0];
  const raw = new Uint8Array([0, 255, 0, 0, 128, 0, 0, 255, 1]);
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', ihdr),
    ...extra.flat(),
    ...chunk('IDAT', zlibSync(raw)),
    ...chunk('IEND', []),
  ]);
}

interface ParsedChunk {
  type: string;
  data: Uint8Array;
  crcOk: boolean;
}

function parseChunks(bytes: Uint8Array): ParsedChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: ParsedChunk[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const crc = view.getUint32(offset + 8 + length);
    chunks.push({
      type,
      data: bytes.subarray(offset + 8, offset + 8 + length),
      crcOk: crc === crc32(bytes, offset + 4, offset + 8 + length),
    });
    offset += length + 12;
  }
  return chunks;
}

/** SOI, optional segments, a stub SOS with one entropy byte, EOI. */
function jpegFixture(segments: number[][]): Uint8Array {
  return new Uint8Array([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0x00, 0x02, 0x3c, 0xff, 0xd9]);
}

function jfifApp0(units: number, x: number, y: number): number[] {
  return [
    0xff,
    0xe0,
    0x00,
    0x10,
    ...ascii('JFIF\0'),
    1,
    2,
    units,
    x >> 8,
    x & 255,
    y >> 8,
    y & 255,
    0,
    0,
  ];
}

const exifApp1 = [0xff, 0xe1, 0x00, 0x08, ...ascii('Exif\0\0')];
const quantTable = [0xff, 0xdb, 0x00, 0x04, 0x00, 0x01];

describe('crc32', () => {
  it('matches the standard check values', () => {
    expect(crc32(ascii('123456789'))).toBe(0xcbf43926);
    expect(crc32(ascii('IEND'))).toBe(0xae426082);
  });
});

describe('PNG pHYs', () => {
  it.each([72, 96, 300])('writes and reads back %i ppi with valid CRCs', (ppi) => {
    const out = setPngPpi(pngFixture(), ppi);
    expect(getPngPpi(out)).toBe(ppi);

    const chunks = parseChunks(out);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'IEND']);
    expect(chunks.every((c) => c.crcOk)).toBe(true);
    const phys = chunks[1]?.data ?? new Uint8Array();
    const view = new DataView(phys.buffer, phys.byteOffset, phys.byteLength);
    expect(view.getUint32(0)).toBe(ppiToPixelsPerMetre(ppi));
    expect(view.getUint32(4)).toBe(ppiToPixelsPerMetre(ppi));
    expect(phys[8]).toBe(1);
  });

  it('stores round(ppi / 0.0254) pixels per metre', () => {
    expect(ppiToPixelsPerMetre(72)).toBe(2835);
    expect(ppiToPixelsPerMetre(300)).toBe(11811);
  });

  it('replaces an existing pHYs chunk instead of adding a second one', () => {
    const existing = chunk('pHYs', [...u32(3780), ...u32(3780), 1]);
    const input = pngFixture([chunk('tEXt', ascii('Comment\0hi')), existing]);
    expect(getPngPpi(input)).toBe(96);

    const out = setPngPpi(setPngPpi(input, 300), 72);
    const chunks = parseChunks(out);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'tEXt', 'pHYs', 'IDAT', 'IEND']);
    expect(chunks.every((c) => c.crcOk)).toBe(true);
    expect(getPngPpi(out)).toBe(72);
  });

  it('leaves the input untouched and the image data intact', () => {
    const input = pngFixture();
    const before = input.slice();
    const out = setPngPpi(input, 96);
    expect(input).toEqual(before);
    const idat = (bytes: Uint8Array) => parseChunks(bytes).find((c) => c.type === 'IDAT')?.data;
    expect(idat(out)).toEqual(idat(input));
  });

  it('reads null when there is no pHYs or the unit is unknown', () => {
    expect(getPngPpi(pngFixture())).toBeNull();
    expect(getPngPpi(pngFixture([chunk('pHYs', [...u32(1), ...u32(1), 0])]))).toBeNull();
  });

  it('rejects non-PNG input and invalid PPI', () => {
    expect(() => setPngPpi(ascii('not a png'), 72)).toThrow();
    expect(() => setPngPpi(pngFixture(), 0)).toThrow(RangeError);
    expect(() => setPngPpi(pngFixture(), Number.NaN)).toThrow(RangeError);
  });
});

describe('JPEG JFIF density', () => {
  it.each([72, 96, 300])('writes and reads back %i ppi in an existing APP0', (ppi) => {
    const input = jpegFixture([jfifApp0(0, 1, 1), quantTable]);
    const out = setJpegPpi(input, ppi);
    expect(out.length).toBe(input.length);
    expect(getJpegPpi(out)).toBe(ppi);
    expect(out[13]).toBe(1); // units: dots per inch
    expect((out[16] ?? 0) * 256 + (out[17] ?? 0)).toBe(ppi); // Ydensity
  });

  it('replaces an existing density', () => {
    const input = jpegFixture([jfifApp0(1, 300, 300), quantTable]);
    expect(getJpegPpi(input)).toBe(300);
    expect(getJpegPpi(setJpegPpi(input, 72))).toBe(72);
  });

  it.each([72, 96, 300])('inserts an APP0 right after SOI when missing (%i ppi)', (ppi) => {
    const input = jpegFixture([exifApp1, quantTable]);
    expect(getJpegPpi(input)).toBeNull();
    const out = setJpegPpi(input, ppi);
    expect(out.length).toBe(input.length + 18);
    expect([...out.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
    expect([...out.subarray(20)]).toEqual([...input.subarray(2)]);
    expect(getJpegPpi(out)).toBe(ppi);
  });

  it('reads dots per centimetre as PPI and aspect-only density as null', () => {
    expect(getJpegPpi(jpegFixture([jfifApp0(2, 118, 118)]))).toBe(300);
    expect(getJpegPpi(jpegFixture([jfifApp0(0, 1, 1)]))).toBeNull();
  });

  it('rejects non-JPEG input and out-of-range PPI', () => {
    expect(() => setJpegPpi(ascii('nope'), 72)).toThrow();
    expect(() => setJpegPpi(jpegFixture([]), 70000)).toThrow(RangeError);
    expect(() => setJpegPpi(jpegFixture([]), -1)).toThrow(RangeError);
  });
});
