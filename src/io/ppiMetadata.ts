// PPI metadata for exported images: PNG `pHYs` chunks and JPEG JFIF APP0 density fields.
// Pure byte manipulation (no DOM), so it runs in Node tests. Pixels are never touched.

const METRES_PER_INCH = 0.0254;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JFIF_IDENTIFIER = [0x4a, 0x46, 0x49, 0x46, 0x00] as const; // "JFIF\0"

/** Highest PPI a JFIF density field (uint16) can hold. */
export const MAX_JPEG_PPI = 0xffff;

let crcTable: Uint32Array | undefined;

function table(): Uint32Array {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

/** CRC-32 (ISO-HDLC, as used by PNG and ZIP) of `bytes[start, end)`. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  const t = table();
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = (t[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function matches(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, i) => bytes[offset + i] === value);
}

function assertPpi(ppi: number, max: number): void {
  if (!Number.isFinite(ppi) || ppi <= 0 || Math.round(ppi) > max) {
    throw new RangeError(`PPI must be a positive number up to ${max}, got ${ppi}`);
  }
}

// ---------------------------------------------------------------------------------------------
// PNG

interface PngChunk {
  type: string;
  /** Offset of the chunk's length field. */
  offset: number;
  /** Total size: length + type + data + CRC. */
  size: number;
  dataOffset: number;
  dataLength: number;
}

function pngChunks(bytes: Uint8Array): PngChunk[] {
  if (bytes.length < PNG_SIGNATURE.length || !matches(bytes, 0, PNG_SIGNATURE)) {
    throw new Error('Not a PNG file');
  }
  const chunks: PngChunk[] = [];
  let offset = PNG_SIGNATURE.length;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw new Error('Truncated PNG chunk');
    const dataLength = readU32(bytes, offset);
    const size = dataLength + 12;
    if (offset + size > bytes.length) throw new Error('Truncated PNG chunk');
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    chunks.push({ type, offset, size, dataOffset: offset + 8, dataLength });
    offset += size;
    if (type === 'IEND') break;
  }
  return chunks;
}

/** Pixels per metre stored for `ppi`: round(ppi / 0.0254). */
export function ppiToPixelsPerMetre(ppi: number): number {
  return Math.round(ppi / METRES_PER_INCH);
}

/** Returns a copy of `bytes` with a `pHYs` chunk (unit: metre) set to `ppi`, placed before the first IDAT. */
export function setPngPpi(bytes: Uint8Array, ppi: number): Uint8Array {
  assertPpi(ppi, Math.floor(0xffffffff * METRES_PER_INCH));
  const chunks = pngChunks(bytes);
  const firstIdat = chunks.find((chunk) => chunk.type === 'IDAT');
  if (!firstIdat) throw new Error('PNG has no IDAT chunk');

  const ppm = ppiToPixelsPerMetre(ppi);
  const phys = new Uint8Array(21);
  writeU32(phys, 0, 9);
  phys.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  writeU32(phys, 8, ppm);
  writeU32(phys, 12, ppm);
  phys[16] = 1; // unit: metre
  writeU32(phys, 17, crc32(phys, 4, 17));

  const kept = chunks.filter((chunk) => chunk.type !== 'pHYs');
  const keptSize = kept.reduce((sum, chunk) => sum + chunk.size, 0);
  const out = new Uint8Array(PNG_SIGNATURE.length + keptSize + phys.length);
  out.set(PNG_SIGNATURE, 0);
  let offset = PNG_SIGNATURE.length;
  for (const chunk of kept) {
    if (chunk === firstIdat) {
      out.set(phys, offset);
      offset += phys.length;
    }
    out.set(bytes.subarray(chunk.offset, chunk.offset + chunk.size), offset);
    offset += chunk.size;
  }
  return out;
}

/** PPI from the `pHYs` chunk, rounded to an integer; null when absent or not in metres. */
export function getPngPpi(bytes: Uint8Array): number | null {
  const phys = pngChunks(bytes).find((chunk) => chunk.type === 'pHYs');
  if (!phys || phys.dataLength !== 9) return null;
  if (bytes[phys.dataOffset + 8] !== 1) return null;
  const ppm = readU32(bytes, phys.dataOffset);
  return ppm === 0 ? null : Math.round(ppm * METRES_PER_INCH);
}

// ---------------------------------------------------------------------------------------------
// JPEG

/** Offset of the JFIF APP0 marker (0xFF of 0xFFE0), or -1 when the file has none before the scan. */
function findJfifApp0(bytes: Uint8Array): number {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('Not a JPEG file');
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error('Malformed JPEG segment');
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return -1; // start of scan / end of image
    const length = readU16(bytes, offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) throw new Error('Truncated JPEG segment');
    if (marker === 0xe0 && length >= 16 && matches(bytes, offset + 4, JFIF_IDENTIFIER)) {
      return offset;
    }
    offset += 2 + length;
  }
  return -1;
}

/**
 * Returns a copy of `bytes` whose JFIF APP0 density is `ppi` dots per inch (units 1), rounded to
 * an integer. An APP0 segment is inserted right after SOI when the file has none.
 */
export function setJpegPpi(bytes: Uint8Array, ppi: number): Uint8Array {
  assertPpi(ppi, MAX_JPEG_PPI);
  const density = Math.max(1, Math.round(ppi));
  const app0 = findJfifApp0(bytes);
  if (app0 >= 0) {
    const out = bytes.slice();
    out[app0 + 11] = 1;
    writeU16(out, app0 + 12, density);
    writeU16(out, app0 + 14, density);
    return out;
  }
  const segment = new Uint8Array(18);
  segment.set([0xff, 0xe0], 0);
  writeU16(segment, 2, 16);
  segment.set(JFIF_IDENTIFIER, 4);
  segment.set([1, 1], 9); // JFIF 1.01
  segment[11] = 1; // units: dots per inch
  writeU16(segment, 12, density);
  writeU16(segment, 14, density);
  // Thumbnail width/height stay 0.
  const out = new Uint8Array(bytes.length + segment.length);
  out.set(bytes.subarray(0, 2), 0);
  out.set(segment, 2);
  out.set(bytes.subarray(2), 2 + segment.length);
  return out;
}

/** Horizontal PPI from the JFIF APP0 density; null when absent or only an aspect ratio (units 0). */
export function getJpegPpi(bytes: Uint8Array): number | null {
  const app0 = findJfifApp0(bytes);
  if (app0 < 0) return null;
  const units = bytes[app0 + 11];
  const density = readU16(bytes, app0 + 12);
  if (density === 0) return null;
  if (units === 1) return density;
  if (units === 2) return Math.round(density * 2.54);
  return null;
}
