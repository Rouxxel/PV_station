// The `PngCodec` the project format uses in the app. Layer buffers go through the lossless RGBA
// encoder from `imageCodec`; masks are written as 8-bit greyscale PNGs. Our own PNGs (8-bit grey
// or RGBA, not interlaced) are decoded here with fflate, so reopening a project is byte-exact and
// needs neither the GPU nor a canvas; any other PNG falls back to the webview decoder as RGBA.

import { unzlibSync, zlibSync } from 'fflate';
import type { DecodedImage, PixelData, PngCodec } from '../core/project/format';
import { decodeImage, encodePng, MAX_IMAGE_SIDE } from './imageCodec';
import { crc32 } from './ppiMetadata';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const COLOR_GRAY = 0;
const COLOR_RGBA = 6;

const ascii = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function predictor(type: number, a: number, b: number, c: number): number {
  if (type === 1) return a;
  if (type === 2) return b;
  if (type === 3) return (a + b) >> 1;
  if (type === 4) return paeth(a, b, c);
  return 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(ascii(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function checkGray(pixels: PixelData, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`Invalid image size ${width} × ${height}`);
  }
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    throw new RangeError(`Image is ${width} × ${height} px; the limit is ${MAX_IMAGE_SIDE} px`);
  }
  if (pixels.length !== width * height) {
    throw new RangeError(`Expected ${width * height} grey bytes, got ${pixels.length}`);
  }
}

/**
 * Encodes 8-bit grey values (one byte per pixel) as a lossless greyscale PNG. Each row uses the
 * PNG filter with the smallest sum of absolute signed residuals.
 */
export function encodeGrayPng(pixels: PixelData, width: number, height: number): Uint8Array {
  checkGray(pixels, width, height);
  const filtered = new Uint8Array((width + 1) * height);
  const row = new Uint8Array(width);
  const best = new Uint8Array(width);
  for (let y = 0; y < height; y++) {
    const start = y * width;
    const prev = start - width;
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type < 5; type++) {
      let score = 0;
      for (let x = 0; x < width; x++) {
        const a = x > 0 ? (pixels[start + x - 1] ?? 0) : 0;
        const b = y > 0 ? (pixels[prev + x] ?? 0) : 0;
        const c = x > 0 && y > 0 ? (pixels[prev + x - 1] ?? 0) : 0;
        const value = ((pixels[start + x] ?? 0) - predictor(type, a, b, c)) & 0xff;
        row[x] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best.set(row);
      }
    }
    filtered[y * (width + 1)] = bestType;
    filtered.set(best, y * (width + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, COLOR_GRAY, 0, 0, 0], 8); // 8-bit, greyscale, deflate, adaptive filter, no interlace
  return concat([
    new Uint8Array(SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibSync(filtered, { level: 6 })),
    chunk('IEND', new Uint8Array()),
  ]);
}

/**
 * Decodes 8-bit greyscale or RGBA PNGs without interlacing exactly (grey → `alpha8`, RGBA →
 * `rgba8`). Returns null for any other PNG flavour; throws when the bytes are not a valid PNG.
 */
export function decodeSimplePng(bytes: Uint8Array): DecodedImage | null {
  if (bytes.length < 8 || !SIGNATURE.every((value, i) => bytes[i] === value)) {
    throw new Error('Not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let header: { width: number; height: number; color: number } | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error('Truncated PNG chunk');
    if (crc32(bytes, offset + 4, dataEnd) !== view.getUint32(dataEnd)) {
      throw new Error(`Bad CRC in PNG chunk ${type}`);
    }
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Bad PNG header');
      const depth = bytes[dataStart + 8];
      const color = bytes[dataStart + 9] ?? -1;
      const interlace = bytes[dataStart + 12];
      if (depth !== 8 || interlace !== 0 || (color !== COLOR_GRAY && color !== COLOR_RGBA)) {
        return null;
      }
      header = {
        width: view.getUint32(dataStart),
        height: view.getUint32(dataStart + 4),
        color,
      };
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!header || !ended || idat.length === 0) throw new Error('Incomplete PNG file');
  const { width, height, color } = header;
  if (width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    throw new Error(`Unsupported PNG size ${width} × ${height}`);
  }

  const bpp = color === COLOR_GRAY ? 1 : 4;
  const stride = width * bpp;
  const raw = unzlibSync(concat(idat));
  if (raw.length !== (stride + 1) * height) throw new Error('PNG image data has the wrong size');
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)] ?? 0;
    if (type > 4) throw new Error(`Unknown PNG filter ${type}`);
    const src = y * (stride + 1) + 1;
    const start = y * stride;
    const prev = start - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? (pixels[start + i - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[prev + i] ?? 0) : 0;
      const c = i >= bpp && y > 0 ? (pixels[prev + i - bpp] ?? 0) : 0;
      pixels[start + i] = ((raw[src + i] ?? 0) + predictor(type, a, b, c)) & 0xff;
    }
  }
  return color === COLOR_GRAY
    ? { width, height, kind: 'alpha8', pixels }
    : {
        width,
        height,
        kind: 'rgba8',
        pixels: new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length),
      };
}

/** PNG codec for `.pvs` files: exact for everything PV Station writes. */
export const pngCodec: PngCodec = {
  encodeRgba: async (pixels, width, height) => encodePng(pixels, width, height),
  encodeGray: async (pixels, width, height) => encodeGrayPng(pixels, width, height),
  decode: async (bytes) => {
    const simple = decodeSimplePng(bytes);
    if (simple) return simple;
    const decoded = await decodeImage(bytes, 'image/png');
    return { width: decoded.width, height: decoded.height, kind: 'rgba8', pixels: decoded.pixels };
  },
};
