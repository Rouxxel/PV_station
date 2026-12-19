// History snapshot compression off the main thread.
//
// This module is both the Web Worker entry (loaded through Vite's
// `new Worker(new URL('./historyWorker.ts', import.meta.url), { type: 'module' })`) and the
// client API the app calls. When `Worker` is unavailable (Node tests) or the worker fails, the
// client runs the same pure functions synchronously, so results are identical either way.

import { compressSnapshot, decompressSnapshot } from '../core/history/compress';

export type HistoryWorkerRequest =
  | { id: number; op: 'compress'; data: Uint8Array }
  | { id: number; op: 'decompress'; data: Uint8Array; expectedLength: number };

export type HistoryWorkerResponse =
  { id: number; ok: true; data: Uint8Array } | { id: number; ok: false; error: string };

/** Runs one request. Pure; used by the worker and by the synchronous fallback. */
export function handleHistoryWorkerRequest(request: HistoryWorkerRequest): HistoryWorkerResponse {
  try {
    const data =
      request.op === 'compress'
        ? compressSnapshot(request.data)
        : decompressSnapshot(request.data, request.expectedLength);
    return { id: request.id, ok: true, data };
  } catch (error) {
    return { id: request.id, ok: false, error: String(error) };
  }
}

/** The parts of `DedicatedWorkerGlobalScope` this module uses (the project's lib is DOM). */
interface WorkerScope {
  onmessage: ((event: MessageEvent<HistoryWorkerRequest>) => void) | null;
  postMessage(message: HistoryWorkerResponse, transfer: Transferable[]): void;
}

function isWorkerScope(): boolean {
  const scope = globalThis as { WorkerGlobalScope?: abstract new () => unknown };
  return (
    typeof scope.WorkerGlobalScope === 'function' && globalThis instanceof scope.WorkerGlobalScope
  );
}

if (isWorkerScope()) {
  const scope = globalThis as unknown as WorkerScope;
  scope.onmessage = (event) => {
    const response = handleHistoryWorkerRequest(event.data);
    scope.postMessage(response, response.ok ? [response.data.buffer as ArrayBuffer] : []);
  };
}

// ---- Client ----

interface Pending {
  resolve(data: Uint8Array): void;
  reject(error: Error): void;
}

let worker: Worker | null = null;
/** True once creating or running the worker has failed; everything then runs synchronously. */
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
  if (worker || workerBroken) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./historyWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    workerBroken = true;
    return null;
  }
  worker.onmessage = (event: MessageEvent<HistoryWorkerResponse>) => {
    const response = event.data;
    const entry = pending.get(response.id);
    if (!entry) return;
    pending.delete(response.id);
    if (response.ok) entry.resolve(response.data);
    else entry.reject(new Error(response.error));
  };
  worker.onerror = () => failAll('History worker failed');
  return worker;
}

function runSync(request: HistoryWorkerRequest): Promise<Uint8Array> {
  const response = handleHistoryWorkerRequest(request);
  return response.ok ? Promise.resolve(response.data) : Promise.reject(new Error(response.error));
}

function run(request: HistoryWorkerRequest): Promise<Uint8Array> {
  const target = getWorker();
  if (!target) return runSync(request);
  const { data } = request;
  // Transfer a tight buffer only: a view into a larger buffer would hand the worker (and detach)
  // bytes the caller still owns.
  const owned = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
  const message = owned ? request : { ...request, data: data.slice() };
  return new Promise<Uint8Array>((resolve, reject) => {
    pending.set(request.id, { resolve, reject });
    target.postMessage(message, [message.data.buffer as ArrayBuffer]);
  });
}

/**
 * Deflates `raw` (level 1) in the history worker. Takes ownership of `raw`: its buffer is
 * transferred to the worker, so pass a fresh array (e.g. from `extractRect`) and do not reuse it.
 * Rejects if the worker crashes; later calls then run synchronously on the main thread.
 */
export function compressInWorker(raw: Uint8Array): Promise<Uint8Array> {
  return run({ id: nextId++, op: 'compress', data: raw });
}

/** Inflates a snapshot in the history worker. Takes ownership of `bytes` like `compressInWorker`. */
export function decompressInWorker(bytes: Uint8Array, expectedLength: number): Promise<Uint8Array> {
  return run({ id: nextId++, op: 'decompress', data: bytes, expectedLength });
}

/** @internal Test hook: drops the worker and the failure flag. */
export function resetHistoryWorker(): void {
  failAll('History worker reset');
  workerBroken = false;
}
