// Pixel compression and large undo/redo preparation. Live editor arrays are never detached.
import {
  applyRectInTasks,
  compressChunksInTasks,
  extractRectChunks,
  handleHistoryWorkerRequest,
  type BufferLayout,
  type HistoryWorkerRequest,
  type HistoryWorkerResponse,
  type PixelArray,
  type PixelRect,
  type PixelSnapshot,
} from '../core/history/compress';
import { copyForWorker, transferBuffers } from '../core/workerTask';

export { handleHistoryWorkerRequest, type HistoryWorkerRequest, type HistoryWorkerResponse };

interface Pending {
  resolve(data: PixelArray): void;
  reject(error: Error): void;
}

let worker: Worker | null = null;
let workerBroken = false;
let nextId = 0;
const pending = new Map<number, Pending>();

function failAll(reason: string): void {
  workerBroken = true;
  worker?.terminate();
  worker = null;
  for (const entry of pending.values()) entry.reject(new Error(reason));
  pending.clear();
}

function getWorker(): Worker | null {
  if (worker || workerBroken || typeof Worker === 'undefined') return worker;
  try {
    worker = new Worker(new URL('./history.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    workerBroken = true;
    return null;
  }
  worker.onmessage = ({ data }: MessageEvent<HistoryWorkerResponse>) => {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.data);
    else entry.reject(new Error(data.error));
  };
  worker.onerror = () => failAll('History worker failed');
  worker.onmessageerror = () => failAll('History worker reply was unreadable');
  return worker;
}

function run(
  request: HistoryWorkerRequest,
  target: Worker,
  transfer: Transferable[],
): Promise<PixelArray> {
  return new Promise((resolve, reject) => {
    pending.set(request.id, { resolve, reject });
    try {
      target.postMessage(request, transfer);
    } catch (error) {
      pending.delete(request.id);
      reject(error);
    }
  });
}

/** Deflates `raw` in the worker, which takes ownership of its backing buffer. */
export async function compressInWorker(raw: Uint8Array): Promise<Uint8Array> {
  const target = getWorker();
  if (!target) return compressChunksInTasks([raw]);
  const owned =
    raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? raw
      : await copyForWorker(raw);
  return (await run(
    { id: nextId++, op: 'compress', data: owned },
    target,
    transferBuffers([owned]),
  )) as Uint8Array;
}

export async function compressHistoryRect(
  buffer: PixelArray,
  layout: BufferLayout,
  rect: PixelRect,
): Promise<Uint8Array> {
  const chunks = await extractRectChunks(buffer, layout, rect);
  const target = getWorker();
  if (!target) return compressChunksInTasks(chunks);
  try {
    return (await run(
      { id: nextId++, op: 'compress-chunks', chunks },
      target,
      transferBuffers(chunks),
    )) as Uint8Array;
  } catch {
    const fallback = chunks.some((chunk) => chunk.buffer.byteLength === 0)
      ? await extractRectChunks(buffer, layout, rect)
      : chunks;
    return compressChunksInTasks(fallback);
  }
}

async function inflateInTasks(bytes: Uint8Array, expectedLength: number): Promise<Uint8Array> {
  let inputOffset = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (inputOffset === bytes.length) {
        controller.close();
        return;
      }
      const chunk = bytes.subarray(
        inputOffset,
        inputOffset + 128 * 1024,
      ) as Uint8Array<ArrayBuffer>;
      controller.enqueue(chunk);
      inputOffset += chunk.byteLength;
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const pixels = new Uint8Array(expectedLength);
  let offset = 0;
  let sinceYield = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pixels.set(chunk.value, offset);
      offset += chunk.value.length;
      sinceYield += chunk.value.length;
      if (sinceYield >= 2 * 1024 * 1024) {
        sinceYield = 0;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (offset !== expectedLength) throw new RangeError('History snapshot length changed');
    return pixels;
  } finally {
    await reader.cancel();
  }
}

/** Inflates an owned snapshot. The worker may detach its backing buffer. */
export async function decompressInWorker(
  bytes: Uint8Array,
  expectedLength: number,
): Promise<Uint8Array> {
  const target = getWorker();
  if (!target) return inflateInTasks(bytes, expectedLength);
  const owned =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : await copyForWorker(bytes);
  return (await run(
    { id: nextId++, op: 'decompress', data: owned, expectedLength },
    target,
    transferBuffers([owned]),
  )) as Uint8Array;
}

export async function restoreHistorySnapshot(
  buffer: PixelArray,
  width: number,
  snapshot: PixelSnapshot,
): Promise<PixelArray> {
  const target = getWorker();
  const { rect, channels, data } = snapshot;
  const full =
    rect.x === 0 &&
    rect.y === 0 &&
    rect.width === width &&
    rect.height * width * channels === buffer.length;
  const expectedLength = rect.width * rect.height * channels;
  if (target) {
    try {
      const bytes = await copyForWorker(data);
      if (full) {
        const pixels = await decompressInWorker(bytes, expectedLength);
        return buffer instanceof Uint8ClampedArray
          ? new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
          : pixels;
      }
      const copy = await copyForWorker(buffer);
      return await run(
        {
          id: nextId++,
          op: 'restore',
          buffer: copy,
          width,
          snapshot: { ...snapshot, data: bytes },
        },
        target,
        transferBuffers([copy, bytes]),
      );
    } catch {
      // The retained snapshot and editor buffer stay attached across both attempts.
    }
  }
  const pixels = await inflateInTasks(data, expectedLength);
  return applyRectInTasks(buffer, { width, channels }, rect, pixels);
}

/** @internal Test hook: drops the worker and the failure flag. */
export function resetHistoryWorker(): void {
  failAll('History worker reset');
  workerBroken = false;
}
