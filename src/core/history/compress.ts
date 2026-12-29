// History snapshot compression: dirty-rect cut/paste and fflate deflate (level 1). Pure and
// Node-testable; the Web Worker in `state/historyWorker.ts` runs the same functions off the main
// thread.

import { Deflate, deflateSync, inflateSync } from 'fflate';
import { copyForWorker } from '../workerTask';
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

export type HistoryWorkerRequest =
  | { id: number; op: 'compress'; data: Uint8Array }
  | { id: number; op: 'compress-chunks'; chunks: Uint8Array[] }
  | { id: number; op: 'decompress'; data: Uint8Array; expectedLength: number }
  | { id: number; op: 'restore'; buffer: PixelArray; width: number; snapshot: PixelSnapshot };

export type HistoryWorkerResponse =
  { id: number; ok: true; data: PixelArray } | { id: number; ok: false; error: string };

export function handleHistoryWorkerRequest(
  request: Exclude<HistoryWorkerRequest, { op: 'restore' }>,
): { id: number; ok: true; data: Uint8Array } | { id: number; ok: false; error: string };
export function handleHistoryWorkerRequest(request: HistoryWorkerRequest): HistoryWorkerResponse;
export function handleHistoryWorkerRequest(request: HistoryWorkerRequest): HistoryWorkerResponse {
  try {
    let data: PixelArray;
    switch (request.op) {
      case 'compress':
        data = compressSnapshot(request.data);
        break;
      case 'compress-chunks':
        data = compressSnapshot(joinChunks(request.chunks));
        break;
      case 'decompress':
        data = decompressSnapshot(request.data, request.expectedLength);
        break;
      case 'restore':
        data = restoreSnapshot(request.buffer, request.width, request.snapshot);
        break;
    }
    return { id: request.id, ok: true, data };
  } catch (error) {
    return { id: request.id, ok: false, error: String(error) };
  }
}

const bytesPerTask = 2 * 1024 * 1024;
const captureBytesPerTask = 256 * 1024;
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function checkSnapshotRect(buffer: PixelArray, layout: BufferLayout, rect: PixelRect): void {
  validateRect(rect, layout.width, bufferHeight(buffer, layout));
}

/**
 * Copies large dirty rectangles into independently transferable row bands. Allocate each band
 * after a task boundary so capturing the before and after sides does not allocate two 4K arrays
 * in the task that installed the new pixels.
 */
export async function extractRectChunks(
  buffer: PixelArray,
  layout: BufferLayout,
  rect: PixelRect,
): Promise<Uint8Array[]> {
  checkSnapshotRect(buffer, layout, rect);
  if (rectByteLength(rect, layout.channels) <= captureBytesPerTask) {
    return [extractRect(buffer, layout, rect)];
  }
  const chunks: Uint8Array[] = [];
  const rows = Math.max(1, Math.floor(captureBytesPerTask / (rect.width * layout.channels)));
  for (let row = 0; row < rect.height; row += rows) {
    await nextTask();
    chunks.push(
      extractRect(buffer, layout, {
        ...rect,
        y: rect.y + row,
        height: Math.min(rows, rect.height - row),
      }),
    );
  }
  return chunks;
}

export async function applyRectInTasks(
  buffer: PixelArray,
  layout: BufferLayout,
  rect: PixelRect,
  pixels: Uint8Array,
): Promise<PixelArray> {
  checkSnapshotRect(buffer, layout, rect);
  if (pixels.length !== rectByteLength(rect, layout.channels)) {
    throw new RangeError('History snapshot has the wrong length');
  }
  const target = asBytes(await copyForWorker(buffer));
  const rowBytes = layout.width * layout.channels;
  const rectRowBytes = rect.width * layout.channels;
  const rows = Math.max(1, Math.floor(bytesPerTask / Math.max(1, rectRowBytes)));
  for (let base = 0; base < rect.height; base += rows) {
    for (let row = base; row < Math.min(base + rows, rect.height); row++) {
      const start = (rect.y + row) * rowBytes + rect.x * layout.channels;
      target.set(pixels.subarray(row * rectRowBytes, (row + 1) * rectRowBytes), start);
    }
    if (pixels.length > bytesPerTask) await nextTask();
  }
  return buffer instanceof Uint8ClampedArray
    ? new Uint8ClampedArray(target.buffer, target.byteOffset, target.byteLength)
    : target;
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** A worker crash must not move a full deflate or raw 4K allocation back to the editor. */
export async function compressChunksInTasks(chunks: readonly Uint8Array[]): Promise<Uint8Array> {
  const blockSize = 128 * 1024;
  if (typeof Worker === 'undefined' || (chunks.length === 1 && chunks[0]!.length <= blockSize)) {
    return compressSnapshot(joinChunks(chunks));
  }

  const blocks: Uint8Array[] = [];
  const deflater = new Deflate({ level: SNAPSHOT_DEFLATE_LEVEL }, (block) => blocks.push(block));
  for (const [index, chunk] of chunks.entries()) {
    for (let start = 0; start < chunk.length; start += blockSize) {
      const end = start + blockSize;
      deflater.push(chunk.subarray(start, end), index === chunks.length - 1 && end >= chunk.length);
      await nextTask();
    }
  }
  const compressed = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0));
  let offset = 0;
  for (const block of blocks) {
    compressed.set(block, offset);
    offset += block.length;
    if (compressed.length > bytesPerTask) await nextTask();
  }
  return compressed;
}
