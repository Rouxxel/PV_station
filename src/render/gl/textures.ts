// Texture + framebuffer pool and the straight <-> premultiplied upload/readback boundary.
//
// Colour textures on the GPU always hold PREMULTIPLIED alpha; the CPU side (storage, history,
// export) is always STRAIGHT RGBA8. The conversion happens here, on the CPU, through exact
// 256x256 lookup tables:
// - it is bit-exact and identical on every driver (GPU float -> unorm8 rounding is not pinned
//   down by the GLES spec, so a shader pass could differ between ANGLE/SwiftShader/WebKit);
// - it needs no staging texture or extra draw, and RGBA16F uploads go up as half floats
//   (2 bytes per channel) instead of 32-bit floats.
// UNPACK_PREMULTIPLY_ALPHA_WEBGL is never used: it applies only to DOM image sources and its
// rounding is browser-defined.
//
// Precision: RGBA16F keeps 11 significant bits, so straight 8-bit colour survives the round
// trip for every alpha 1..255. The RGBA8 fallback quantises premultiplied colour to 8 bits,
// which loses up to round(127.5 / a) levels of straight colour at alpha a (for example one
// level at alpha >= 86, the whole colour at alpha 1). Colour under alpha 0 is never kept.

import type { GlCapabilities } from './context.ts';

/** Requested texture format. `rgba16f` falls back to premultiplied `rgba8` without float targets. */
export type TextureFormat = 'rgba8' | 'r8' | 'rgba16f';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A pooled texture with a framebuffer that renders into it. Row 0 is the first uploaded row. */
export interface PooledTexture {
  readonly texture: WebGLTexture;
  readonly framebuffer: WebGLFramebuffer;
  /** Format the caller asked for. */
  readonly requestedFormat: TextureFormat;
  /** Format actually allocated (differs from `requestedFormat` only on the float fallback). */
  readonly format: TextureFormat;
  readonly width: number;
  readonly height: number;
}

export interface TexturePoolOptions {
  /** Treat float render targets as missing even if available (tests the RGBA8 fallback path). */
  forceRgba8?: boolean;
}

const HALF_UPLOAD_BYTES = 2 * 1024 * 1024;

interface FormatSpec {
  internalFormat: number;
  format: number;
  type: number;
  channels: 1 | 4;
}

export class TexturePool {
  /** True when `rgba16f` requests are served with premultiplied `rgba8` textures. */
  readonly floatFallback: boolean;

  private readonly free = new Map<string, PooledTexture[]>();
  private readonly inUse = new Set<PooledTexture>();
  private halfUploadBuffer: Uint16Array | undefined;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly caps: GlCapabilities,
    options: TexturePoolOptions = {},
  ) {
    this.floatFallback = options.forceRgba8 === true || !caps.floatRenderTargets;
  }

  /** Format that a request for `format` resolves to on this pool. */
  resolveFormat(format: TextureFormat): TextureFormat {
    return format === 'rgba16f' && this.floatFallback ? 'rgba8' : format;
  }

  /** Returns a texture of the given size. Contents are undefined (a reused texture keeps old pixels). */
  acquire(requestedFormat: TextureFormat, width: number, height: number): PooledTexture {
    assertSize(width, height, this.caps.maxTextureSize);
    const format = this.resolveFormat(requestedFormat);
    const reused = this.free.get(poolKey(format, width, height))?.pop();
    const pooled = reused
      ? { ...reused, requestedFormat }
      : this.allocate(requestedFormat, format, width, height);
    this.inUse.add(pooled);
    return pooled;
  }

  /** Returns a texture to the pool. Releasing a texture twice or from another pool throws. */
  release(texture: PooledTexture): void {
    if (!this.inUse.delete(texture)) {
      throw new Error('Texture is not in use by this pool.');
    }
    const key = poolKey(texture.format, texture.width, texture.height);
    const list = this.free.get(key) ?? [];
    list.push(texture);
    this.free.set(key, list);
  }

  /** Deletes every released texture (in-use textures are kept). */
  trim(): void {
    for (const list of this.free.values()) {
      for (const texture of list) {
        this.destroy(texture);
      }
    }
    this.free.clear();
  }

  /** Deletes every texture the pool created, in use or not. */
  dispose(): void {
    this.trim();
    for (const texture of this.inUse) {
      this.destroy(texture);
    }
    this.inUse.clear();
    this.halfUploadBuffer = undefined;
  }

  /**
   * Forgets every texture without deleting it; call after a context loss, when the GL objects
   * are already gone.
   */
  invalidate(): void {
    this.free.clear();
    this.inUse.clear();
  }

  /** Uploads straight RGBA8 pixels into a new premultiplied colour texture. */
  upload(
    straightRgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    format: 'rgba8' | 'rgba16f' = 'rgba16f',
  ): PooledTexture {
    assertLength(straightRgba, width * height * 4);
    const texture = this.acquire(format, width, height);
    if (texture.format === 'rgba16f') {
      this.writeHalf(texture, straightRgba);
    } else {
      this.write(texture, premultiplyToBytes(straightRgba));
    }
    return texture;
  }

  /** Uploads an 8-bit mask (selection, layer mask) into a new `r8` texture. */
  uploadMask(alpha: Uint8Array | Uint8ClampedArray, width: number, height: number): PooledTexture {
    assertLength(alpha, width * height);
    const texture = this.acquire('r8', width, height);
    this.write(texture, alpha);
    return texture;
  }

  /**
   * Reads a premultiplied colour texture back as straight RGBA8, rounding to nearest:
   * `c = a > 0 ? round(c_p / a * 255) : 0`.
   */
  readback(texture: PooledTexture, rect?: Rect): Uint8ClampedArray {
    if (texture.format === 'r8') {
      throw new Error('readback() expects a colour texture; use readbackMask() for r8.');
    }
    const area = resolveRect(texture, rect);
    const count = area.width * area.height;
    if (texture.format === 'rgba16f') {
      const floats = new Float32Array(count * 4);
      this.readPixels(texture, area, this.gl.FLOAT, floats);
      return unpremultiplyFloats(floats);
    }
    const bytes = new Uint8Array(count * 4);
    this.readPixels(texture, area, this.gl.UNSIGNED_BYTE, bytes);
    return unpremultiplyBytes(bytes);
  }

  /** Reads an `r8` mask texture back unchanged. */
  readbackMask(texture: PooledTexture, rect?: Rect): Uint8Array {
    if (texture.format !== 'r8') {
      throw new Error('readbackMask() expects an r8 texture.');
    }
    const area = resolveRect(texture, rect);
    const count = area.width * area.height;
    // RGBA/UNSIGNED_BYTE is the one read format every implementation must support for R8.
    const rgba = new Uint8Array(count * 4);
    this.readPixels(texture, area, this.gl.UNSIGNED_BYTE, rgba);
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = rgba[i * 4] ?? 0;
    }
    return out;
  }

  private allocate(
    requestedFormat: TextureFormat,
    format: TextureFormat,
    width: number,
    height: number,
  ): PooledTexture {
    const { gl } = this;
    const spec = formatSpec(gl, format);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, spec.internalFormat, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error(
        `Framebuffer for ${format} ${width}x${height} is incomplete (0x${status.toString(16)}).`,
      );
    }
    return { texture, framebuffer, requestedFormat, format, width, height };
  }

  private writeHalf(texture: PooledTexture, straight: Uint8Array | Uint8ClampedArray): void {
    const { gl } = this;
    const { width, height } = texture;
    const stride = width * 4;
    const rows = Math.max(
      1,
      Math.floor(HALF_UPLOAD_BYTES / (stride * Uint16Array.BYTES_PER_ELEMENT)),
    );
    const length = Math.min(rows, height) * stride;
    // Pack and submit whole rows while the converted data is still hot in cache. WebGL
    // consumes the client bytes during each call, so the same bounded buffer serves every band.
    const data =
      this.halfUploadBuffer && this.halfUploadBuffer.length >= length
        ? this.halfUploadBuffer
        : (this.halfUploadBuffer = new Uint16Array(length));
    const spec = this.bindForUpload(texture);
    for (let y = 0; y < height; y += rows) {
      const count = Math.min(rows, height - y);
      packHalfPixels(straight, data, y * stride, count * stride);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, width, count, spec.format, spec.type, data);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private bindForUpload(texture: PooledTexture): FormatSpec {
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, texture.texture);
    // Rows are tightly packed (odd widths, 1-byte masks); never let WebGL touch the values.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    return formatSpec(gl, texture.format);
  }

  private write(texture: PooledTexture, data: ArrayBufferView): void {
    const { gl } = this;
    const spec = this.bindForUpload(texture);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      texture.width,
      texture.height,
      spec.format,
      spec.type,
      data,
    );
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private readPixels(texture: PooledTexture, area: Rect, type: number, out: ArrayBufferView): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, texture.framebuffer);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(area.x, area.y, area.width, area.height, gl.RGBA, type, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private destroy(texture: PooledTexture): void {
    this.gl.deleteFramebuffer(texture.framebuffer);
    this.gl.deleteTexture(texture.texture);
  }
}

function formatSpec(gl: WebGL2RenderingContext, format: TextureFormat): FormatSpec {
  switch (format) {
    case 'rgba8':
      return { internalFormat: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, channels: 4 };
    case 'r8':
      return { internalFormat: gl.R8, format: gl.RED, type: gl.UNSIGNED_BYTE, channels: 1 };
    case 'rgba16f':
      return { internalFormat: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT, channels: 4 };
  }
}

function poolKey(format: TextureFormat, width: number, height: number): string {
  return `${format}:${width}x${height}`;
}

function assertSize(width: number, height: number, max: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`Texture size must be positive integers, got ${width}x${height}.`);
  }
  if (width > max || height > max) {
    throw new RangeError(`Texture size ${width}x${height} exceeds MAX_TEXTURE_SIZE ${max}.`);
  }
}

function assertLength(data: ArrayLike<number>, expected: number): void {
  if (data.length !== expected) {
    throw new RangeError(`Expected ${expected} values, got ${data.length}.`);
  }
}

function resolveRect(texture: PooledTexture, rect?: Rect): Rect {
  const area = rect ?? { x: 0, y: 0, width: texture.width, height: texture.height };
  const valid =
    [area.x, area.y, area.width, area.height].every(Number.isInteger) &&
    area.x >= 0 &&
    area.y >= 0 &&
    area.width >= 1 &&
    area.height >= 1 &&
    area.x + area.width <= texture.width &&
    area.y + area.height <= texture.height;
  if (!valid) {
    throw new RangeError(
      `Rect ${JSON.stringify(area)} is outside the ${texture.width}x${texture.height} texture.`,
    );
  }
  return area;
}

// --- straight <-> premultiplied conversion -------------------------------------------------

let byteTable: Uint8Array | undefined;
let halfTable: Uint16Array | undefined;
let opaqueHalfPairs: Uint32Array | undefined;

const littleEndian = new Uint32Array(new Uint16Array([1, 0]).buffer)[0] === 1;
const OPAQUE_ROW = 255 * 256;

/** `round(c * a / 255)` indexed by `a * 256 + c`. */
function premultiplyByteTable(): Uint8Array {
  if (!byteTable) {
    byteTable = new Uint8Array(256 * 256);
    for (let a = 0; a < 256; a++) {
      for (let c = 0; c < 256; c++) {
        byteTable[a * 256 + c] = Math.round((c * a) / 255);
      }
    }
  }
  return byteTable;
}

/** Half-float bits of `(c / 255) * (a / 255)` indexed by `a * 256 + c`. */
function premultiplyHalfTable(): Uint16Array {
  if (!halfTable) {
    halfTable = new Uint16Array(256 * 256);
    for (let a = 0; a < 256; a++) {
      for (let c = 0; c < 256; c++) {
        halfTable[a * 256 + c] = toHalfBits((c * a) / (255 * 255));
      }
    }
  }
  return halfTable;
}

export function premultiplyToBytes(straight: ArrayLike<number>): Uint8Array {
  const table = premultiplyByteTable();
  const out = new Uint8Array(straight.length);
  for (let i = 0; i < straight.length; i += 4) {
    const row = (straight[i + 3] ?? 0) * 256;
    out[i] = table[row + (straight[i] ?? 0)] ?? 0;
    out[i + 1] = table[row + (straight[i + 1] ?? 0)] ?? 0;
    out[i + 2] = table[row + (straight[i + 2] ?? 0)] ?? 0;
    out[i + 3] = straight[i + 3] ?? 0;
  }
  return out;
}

/** Two full-alpha half-float channels in the order they are written on little-endian hosts. */
function opaqueHalfPairTable(table: Uint16Array): Uint32Array {
  if (!opaqueHalfPairs) {
    opaqueHalfPairs = new Uint32Array(256 * 256);
    for (let second = 0; second < 256; second++) {
      const high = table[OPAQUE_ROW + second]! << 16;
      for (let first = 0; first < 256; first++) {
        opaqueHalfPairs[(second << 8) | first] = high | table[OPAQUE_ROW + first]!;
      }
    }
  }
  return opaqueHalfPairs;
}

function packHalfPixels(
  straight: Uint8Array | Uint8ClampedArray,
  out: Uint16Array,
  start: number,
  length: number,
): void {
  const table = premultiplyHalfTable();
  const byteOffset = straight.byteOffset + start;
  if (littleEndian && byteOffset % 4 === 0) {
    // One packed RGBA read and two half-float pair writes per pixel. A fully opaque
    // pixel can use one combined lookup for its red and green channels.
    const source = new Uint32Array(straight.buffer, byteOffset, length / 4);
    const pairs = new Uint32Array(out.buffer, out.byteOffset, length / 2);
    const opaque = opaqueHalfPairTable(table);
    const count = length / 4;
    for (let i = 0, j = 0; i < count; i++, j += 2) {
      const pixel = source[i]!;
      const upper = pixel >>> 16;
      if (upper >= 0xff00) {
        pairs[j] = opaque[pixel & 0xffff]!;
        pairs[j + 1] = opaque[upper]!;
      } else {
        const a = upper >>> 8;
        const row = a << 8;
        const r = pixel & 255;
        const g = (pixel >>> 8) & 255;
        const b = upper & 255;
        pairs[j] = table[row | r]! | (table[row | g]! << 16);
        pairs[j + 1] = table[row | b]! | (table[OPAQUE_ROW + a]! << 16);
      }
    }
    return;
  }
  for (let i = 0, input = start; i < length; i += 4, input += 4) {
    const a = straight[input + 3]!;
    const row = a * 256;
    out[i] = table[row + straight[input]!]!;
    out[i + 1] = table[row + straight[input + 1]!]!;
    out[i + 2] = table[row + straight[input + 2]!]!;
    out[i + 3] = table[OPAQUE_ROW + a]!;
  }
}

export function premultiplyToHalf(straight: ArrayLike<number>): Uint16Array {
  const out = new Uint16Array(straight.length);
  if (
    (straight instanceof Uint8Array || straight instanceof Uint8ClampedArray) &&
    straight.length % 4 === 0
  ) {
    packHalfPixels(straight, out, 0, straight.length);
    return out;
  }
  const table = premultiplyHalfTable();
  for (let i = 0; i < straight.length; i += 4) {
    const a = straight[i + 3] ?? 0;
    const row = a * 256;
    out[i] = table[row + (straight[i] ?? 0)] ?? 0;
    out[i + 1] = table[row + (straight[i + 1] ?? 0)] ?? 0;
    out[i + 2] = table[row + (straight[i + 2] ?? 0)] ?? 0;
    out[i + 3] = table[255 * 256 + a] ?? 0; // a/255 exactly as the alpha channel
  }
  return out;
}

/** Premultiplied RGBA8 -> straight RGBA8. */
export function unpremultiplyBytes(premultiplied: ArrayLike<number>): Uint8ClampedArray {
  const out = new Uint8ClampedArray(premultiplied.length);
  for (let i = 0; i < premultiplied.length; i += 4) {
    out[i + 3] = premultiplied[i + 3] ?? 0;
    // The stored (clamped, rounded) alpha decides: colour under alpha byte 0 is never kept.
    const a = out[i + 3] ?? 0;
    if (a > 0) {
      const scale = 255 / a;
      out[i] = Math.round((premultiplied[i] ?? 0) * scale);
      out[i + 1] = Math.round((premultiplied[i + 1] ?? 0) * scale);
      out[i + 2] = Math.round((premultiplied[i + 2] ?? 0) * scale);
    }
  }
  return out;
}

/** Premultiplied float RGBA (0..1) -> straight RGBA8. */
export function unpremultiplyFloats(premultiplied: ArrayLike<number>): Uint8ClampedArray {
  const out = new Uint8ClampedArray(premultiplied.length);
  for (let i = 0; i < premultiplied.length; i += 4) {
    const a = premultiplied[i + 3] ?? 0;
    const alphaByte = Math.round(a * 255);
    out[i + 3] = alphaByte;
    // Colour under a stored alpha of 0 is never kept, even when the float alpha is just above 0.
    if (alphaByte > 0) {
      const scale = 255 / a;
      out[i] = Math.round((premultiplied[i] ?? 0) * scale);
      out[i + 1] = Math.round((premultiplied[i + 1] ?? 0) * scale);
      out[i + 2] = Math.round((premultiplied[i + 2] ?? 0) * scale);
    }
  }
  return out;
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE 754 binary16 bits of a finite non-negative number, rounded to nearest even. */
export function toHalfBits(value: number): number {
  f32[0] = value;
  const bits = u32[0] ?? 0;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (((bits >>> 23) & 0xff) === 0xff) {
    return sign | 0x7c00 | (mantissa !== 0 ? 0x200 : 0);
  }
  if (exponent >= 0x1f) {
    return sign | 0x7c00;
  }
  if (exponent <= 0) {
    if (exponent < -10) {
      return sign;
    }
    const full = mantissa | 0x800000;
    const shift = 14 - exponent;
    let half = full >>> shift;
    const remainder = full & ((1 << shift) - 1);
    const midpoint = 1 << (shift - 1);
    if (remainder > midpoint || (remainder === midpoint && (half & 1) === 1)) {
      half++;
    }
    return sign | half;
  }
  let half = (exponent << 10) | (mantissa >>> 13);
  const remainder = mantissa & 0x1fff;
  if (remainder > 0x1000 || (remainder === 0x1000 && (half & 1) === 1)) {
    half++; // a carry into the exponent is still the correctly rounded value
  }
  return sign | half;
}
