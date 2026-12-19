// Image file codecs for import and export, running in the webview.
//
// Decoding goes through createImageBitmap with premultiplyAlpha/colorSpaceConversion 'none' and
// reads the bitmap back through a WebGL2 texture: a 2D canvas stores premultiplied pixels and
// would change the colour of partially transparent pixels, while a texture uploaded with
// UNPACK_PREMULTIPLY_ALPHA_WEBGL=false keeps the decoded straight RGBA bytes.
//
// PNG encoding is done here (fflate zlib + PNG filters) instead of canvas.convertToBlob, which
// premultiplies and therefore cannot round-trip partial alpha exactly. JPEG encoding uses the
// canvas after compositing onto white, where premultiplication is a no-op (alpha 255).

import { zlibSync } from 'fflate';
import { crc32 } from './ppiMetadata.ts';

/** Largest width or height accepted, matching the document size limit. */
export const MAX_IMAGE_SIDE = 16384;

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export type ImageCodecErrorCode = 'UNSUPPORTED_FORMAT' | 'CORRUPT_IMAGE' | 'TOO_LARGE';

export class ImageCodecError extends Error {
  readonly code: ImageCodecErrorCode;

  constructor(code: ImageCodecErrorCode, message: string) {
    super(message);
    this.name = 'ImageCodecError';
    this.code = code;
  }
}

export interface DecodedImage {
  width: number;
  height: number;
  /** Straight (non-premultiplied) RGBA8, rows top to bottom. */
  pixels: Uint8ClampedArray;
}

const SUPPORTED_MIMES: readonly ImageMime[] = ['image/png', 'image/jpeg', 'image/webp'];

// ---------------------------------------------------------------------------------------------
// Format sniffing and header dimensions (read before decoding so huge files are rejected early).

function startsWith(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, i) => bytes[offset + i] === value);
}

const ascii = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));

/** The format the bytes actually contain, or null when they match none of the supported ones. */
export function sniffImageMime(bytes: Uint8Array): ImageMime | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, 0, ascii('RIFF')) && startsWith(bytes, 8, ascii('WEBP'))) {
    return 'image/webp';
  }
  return null;
}

const u16be = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u16le = (b: Uint8Array, o: number): number => (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, o: number): number => u16le(b, o) | ((b[o + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, o: number): number => ((u16be(b, o) << 16) | u16be(b, o + 2)) >>> 0;

function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null;
    const length = u16be(bytes, offset + 2);
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof) {
      if (offset + 9 > bytes.length) return null;
      return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (startsWith(bytes, 12, ascii('VP8X')) && bytes.length >= 30) {
    return { width: 1 + u24le(bytes, 24), height: 1 + u24le(bytes, 27) };
  }
  if (startsWith(bytes, 12, ascii('VP8L')) && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    return {
      width: 1 + ((bytes[21] ?? 0) | ((b1 & 0x3f) << 8)),
      height: 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
    };
  }
  if (startsWith(bytes, 12, ascii('VP8 ')) && bytes.length >= 30) {
    return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  }
  return null;
}

/** Width and height from the file header, or null when the header is unreadable. */
export function readImageSize(
  bytes: Uint8Array,
  mime: ImageMime,
): { width: number; height: number } | null {
  let size: { width: number; height: number } | null = null;
  if (mime === 'image/png') {
    if (bytes.length >= 24 && startsWith(bytes, 12, ascii('IHDR'))) {
      size = { width: u32be(bytes, 16), height: u32be(bytes, 20) };
    }
  } else if (mime === 'image/jpeg') {
    size = jpegSize(bytes);
  } else {
    size = webpSize(bytes);
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}

function checkSize(width: number, height: number): void {
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    throw new ImageCodecError(
      'TOO_LARGE',
      `Image is ${width} × ${height} px; the largest supported side is ${MAX_IMAGE_SIDE} px`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Decoding

let readbackGl: WebGL2RenderingContext | null = null;

function readbackContext(): WebGL2RenderingContext | null {
  if (readbackGl && !readbackGl.isContextLost()) return readbackGl;
  readbackGl = new OffscreenCanvas(1, 1).getContext('webgl2', {
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
  });
  return readbackGl;
}

/** Straight RGBA of a bitmap via a texture upload without premultiplication; null if unavailable. */
function readBitmapWithGl(bitmap: ImageBitmap): Uint8Array | null {
  const gl = readbackContext();
  if (!gl) return null;
  const maxSide = Math.min(
    gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
  );
  if (bitmap.width > maxSide || bitmap.height > maxSide) return null;

  const texture = gl.createTexture();
  const framebuffer = gl.createFramebuffer();
  try {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
    const pixels = new Uint8Array(bitmap.width * bitmap.height * 4);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.readPixels(0, 0, bitmap.width, bitmap.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return gl.getError() === gl.NO_ERROR ? pixels : null;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(texture);
  }
}

/** 2D-canvas fallback: exact for opaque pixels, rounds colour under partial alpha. */
function readBitmapWith2d(bitmap: ImageBitmap): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new ImageCodecError('CORRUPT_IMAGE', 'No 2D canvas available to decode');
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
}

/**
 * Decodes PNG, JPEG or WebP bytes to straight RGBA8. The format is taken from the bytes; `mime`
 * (e.g. from the file extension) only rejects unsupported types and mislabelled garbage early.
 */
export async function decodeImage(bytes: Uint8Array, mime?: string): Promise<DecodedImage> {
  if (mime !== undefined && !SUPPORTED_MIMES.some((supported) => supported === mime)) {
    throw new ImageCodecError('UNSUPPORTED_FORMAT', `Unsupported image type: ${mime}`);
  }
  const format = sniffImageMime(bytes);
  if (!format) {
    if (mime !== undefined) throw new ImageCodecError('CORRUPT_IMAGE', 'The image data is damaged');
    throw new ImageCodecError('UNSUPPORTED_FORMAT', 'Not a PNG, JPEG or WebP image');
  }
  const size = readImageSize(bytes, format);
  if (!size) throw new ImageCodecError('CORRUPT_IMAGE', 'The image header is damaged');
  checkSize(size.width, size.height);

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(
      new Blob([bytes as Uint8Array<ArrayBuffer>], { type: format }),
      {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      },
    );
  } catch {
    throw new ImageCodecError('CORRUPT_IMAGE', 'The image data is damaged');
  }
  try {
    checkSize(bitmap.width, bitmap.height);
    const straight = readBitmapWithGl(bitmap);
    const pixels = straight
      ? new Uint8ClampedArray(straight.buffer, straight.byteOffset, straight.byteLength)
      : readBitmapWith2d(bitmap);
    if (format === 'image/jpeg') {
      for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
    }
    return { width: bitmap.width, height: bitmap.height, pixels };
  } finally {
    bitmap.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Encoding

function checkPixels(pixels: ArrayLike<number>, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`Invalid image size ${width} × ${height}`);
  }
  checkSize(width, height);
  if (pixels.length !== width * height * 4) {
    throw new RangeError(`Expected ${width * height * 4} RGBA bytes, got ${pixels.length}`);
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Filters one row with every PNG filter type (bpp 4) and keeps the one with the smallest sum of
 * absolute signed residuals (the heuristic from the PNG specification).
 */
function filterRow(
  pixels: ArrayLike<number>,
  rowStart: number,
  prevStart: number,
  stride: number,
  out: Uint8Array,
  outStart: number,
  candidates: Uint8Array[],
): void {
  let bestType = 0;
  let bestScore = Infinity;
  for (let type = 0; type < 5; type++) {
    const row = candidates[type] as Uint8Array;
    let score = 0;
    for (let i = 0; i < stride; i++) {
      const x = pixels[rowStart + i] ?? 0;
      const a = i >= 4 ? (pixels[rowStart + i - 4] ?? 0) : 0;
      const b = prevStart >= 0 ? (pixels[prevStart + i] ?? 0) : 0;
      const c = i >= 4 && prevStart >= 0 ? (pixels[prevStart + i - 4] ?? 0) : 0;
      let predictor = 0;
      if (type === 1) predictor = a;
      else if (type === 2) predictor = b;
      else if (type === 3) predictor = (a + b) >> 1;
      else if (type === 4) predictor = paeth(a, b, c);
      const value = (x - predictor) & 0xff;
      row[i] = value;
      score += value < 128 ? value : 256 - value;
      // A filter that cannot win stops early; only the winner's row is fully written.
      if (score >= bestScore) break;
    }
    if (score < bestScore) {
      bestScore = score;
      bestType = type;
    }
  }
  out[outStart] = bestType;
  out.set((candidates[bestType] as Uint8Array).subarray(0, stride), outStart + 1);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(ascii(type), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk, 4, 8 + data.length));
  return chunk;
}

/** Encodes straight RGBA8 as a lossless 8-bit RGBA PNG (alpha kept exactly). */
export function encodePng(pixels: ArrayLike<number>, width: number, height: number): Uint8Array {
  checkPixels(pixels, width, height);
  const stride = width * 4;
  const filtered = new Uint8Array((stride + 1) * height);
  const candidates = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    filterRow(
      pixels,
      y * stride,
      y > 0 ? (y - 1) * stride : -1,
      stride,
      filtered,
      y * (stride + 1),
      candidates,
    );
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit, RGBA, deflate, adaptive filtering, no interlace
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibSync(filtered, { level: 6 })),
    pngChunk('IEND', new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Composites straight RGBA onto white: c·a + 255·(1 − a), rounded half up; alpha becomes 255. */
export function flattenOnWhite(pixels: ArrayLike<number>): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] ?? 0;
    for (let k = 0; k < 3; k++) {
      out[i + k] = Math.round(((pixels[i + k] ?? 0) * alpha + 255 * (255 - alpha)) / 255);
    }
    out[i + 3] = 255;
  }
  return out;
}

/** Encodes straight RGBA8 as JPEG after compositing onto white; `quality` is 0–1. */
export async function encodeJpeg(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  quality: number,
): Promise<Uint8Array> {
  checkPixels(pixels, width, height);
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new RangeError(`JPEG quality must be between 0 and 1, got ${quality}`);
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D canvas available to encode JPEG');
  const flat = flattenOnWhite(pixels) as Uint8ClampedArray<ArrayBuffer>;
  context.putImageData(new ImageData(flat, width, height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return new Uint8Array(await blob.arrayBuffer());
}
