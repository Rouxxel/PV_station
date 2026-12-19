// History snapshot compression: dirty-rect cut/paste and fflate deflate (level 1). Pure and
// Node-testable; the Web Worker in `state/historyWorker.ts` runs the same functions off the main
// thread.

import { deflateSync, inflateSync } from 'fflate';
import type { BufferId } from '../document/types';

/** Integer pixel rectangle inside a buffer. */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bytes per pixel: 4 for RGBA8 layer buffers, 1 for 8-bit masks. */
export type Channels = 1 | 4;

/** Pixel data a snapshot can be cut from or pasted into. */
export type PixelArray = Uint8Array | Uint8ClampedArray;

/** A compressed copy of one rectangle of one buffer, as retained by a history command. */
export interface PixelSnapshot {
  bufferId: BufferId;
  rect: PixelRect;
  channels: Channels;
  /** Deflated rect pixels, rows top to bottom, `rect.width * channels` bytes per row. */
  data: Uint8Array;
}

/** Shape of the buffer a rect is cut from: its width in pixels and bytes per pixel. */
export interface BufferLayout {
  width: number;
  channels: Channels;
}

/** Deflate level used for every snapshot: fast, and most of the gain of higher levels. */
export const SNAPSHOT_DEFLATE_LEVEL = 1;

function asBytes(pixels: PixelArray): Uint8Array {
  return pixels instanceof Uint8Array
    ? pixels
    : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
}

/** Deflates raw pixels (level 1). The input is not modified. */
export function compressSnapshot(pixels: PixelArray): Uint8Array {
  return deflateSync(asBytes(pixels), { level: SNAPSHOT_DEFLATE_LEVEL });
}

/**
 * Inflates `bytes` produced by `compressSnapshot`. Throws if the result is not exactly
 * `expectedLength` bytes, so a corrupt or mismatched snapshot can never be pasted.
 */
export function decompressSnapshot(bytes: Uint8Array, expectedLength: number): Uint8Array {
  if (!Number.isInteger(expectedLength) || expectedLength < 0) {
    throw new RangeError(`expectedLength must be an integer >= 0, got ${expectedLength}`);
  }
  // One spare byte detects output longer than expected (fflate stops at the buffer end).
  const out = inflateSync(bytes, { out: new Uint8Array(expectedLength + 1) });
  if (out.length !== expectedLength) {
    throw new RangeError(
      `Snapshot inflated to ${out.length} bytes, expected ${expectedLength} bytes`,
    );
  }
  return out.length === out.buffer.byteLength ? out : out.slice();
}

/** Raw byte length of `rect` at `channels` bytes per pixel. */
export function rectByteLength(rect: PixelRect, channels: Channels): number {
  return rect.width * rect.height * channels;
}

/** The buffer's height in rows; throws if its length does not fit the layout. */
function bufferHeight(buffer: PixelArray, layout: BufferLayout): number {
  const { width, channels } = layout;
  if (!Number.isInteger(width) || width < 1) {
    throw new RangeError(`Buffer width must be an integer >= 1, got ${width}`);
  }
  const rowBytes = width * channels;
  if (buffer.length % rowBytes !== 0) {
    throw new RangeError(
      `Buffer length ${buffer.length} is not a whole number of ${rowBytes}-byte rows`,
    );
  }
  return buffer.length / rowBytes;
}

function validateRect(rect: PixelRect, width: number, height: number): void {
  const { x, y, width: w, height: h } = rect;
  const ints = [x, y, w, h].every(Number.isInteger);
  if (!ints || x < 0 || y < 0 || w < 0 || h < 0 || x + w > width || y + h > height) {
    throw new RangeError(
      `Rect ${x},${y} ${w}x${h} is not an integer rect inside the ${width}x${height} buffer`,
    );
  }
}

/** Copies `rect` out of `buffer` into a new tightly packed array (rows top to bottom). */
export function extractRect(buffer: PixelArray, layout: BufferLayout, rect: PixelRect): Uint8Array {
  const height = bufferHeight(buffer, layout);
  validateRect(rect, layout.width, height);
  const source = asBytes(buffer);
  const rowBytes = layout.width * layout.channels;
  const rectRowBytes = rect.width * layout.channels;
  const out = new Uint8Array(rectRowBytes * rect.height);
  for (let row = 0; row < rect.height; row++) {
    const start = (rect.y + row) * rowBytes + rect.x * layout.channels;
    out.set(source.subarray(start, start + rectRowBytes), row * rectRowBytes);
  }
  return out;
}

/**
 * Returns a NEW array of the same type as `buffer` with `pixels` (as produced by `extractRect`)
 * pasted at `rect`. `buffer` itself is never modified: buffers are replaced, not mutated.
 */
export function applyRect<T extends PixelArray>(
  buffer: T,
  layout: BufferLayout,
  rect: PixelRect,
  pixels: Uint8Array,
): T {
  const height = bufferHeight(buffer, layout);
  validateRect(rect, layout.width, height);
  const expected = rectByteLength(rect, layout.channels);
  if (pixels.length !== expected) {
    throw new RangeError(`Rect pixels are ${pixels.length} bytes, expected ${expected}`);
  }
  const copy = buffer.slice() as T;
  const target = asBytes(copy);
  const rowBytes = layout.width * layout.channels;
  const rectRowBytes = rect.width * layout.channels;
  for (let row = 0; row < rect.height; row++) {
    const start = (rect.y + row) * rowBytes + rect.x * layout.channels;
    target.set(pixels.subarray(row * rectRowBytes, (row + 1) * rectRowBytes), start);
  }
  return copy;
}

/** Cuts `rect` out of `buffer` and compresses it into a snapshot (synchronously). */
export function takeSnapshot(
  bufferId: BufferId,
  buffer: PixelArray,
  layout: BufferLayout,
  rect: PixelRect,
): PixelSnapshot {
  const raw = extractRect(buffer, layout, rect);
  return { bufferId, rect: { ...rect }, channels: layout.channels, data: compressSnapshot(raw) };
}

/** Returns a new copy of `buffer` (row width `width`) with `snapshot` pasted back. */
export function restoreSnapshot<T extends PixelArray>(
  buffer: T,
  width: number,
  snapshot: PixelSnapshot,
): T {
  const { rect, channels } = snapshot;
  const pixels = decompressSnapshot(snapshot.data, rectByteLength(rect, channels));
  return applyRect(buffer, { width, channels }, rect, pixels);
}
