const copyChunkBytes = 2 * 1024 * 1024;
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Copy immutable live buffers before transferring a job, yielding between large copies. */
export async function copyForWorker<T extends Uint8Array | Uint8ClampedArray>(
  source: T,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const copy = (
    source instanceof Uint8ClampedArray
      ? new Uint8ClampedArray(source.length)
      : new Uint8Array(source.length)
  ) as T;
  for (let start = 0; start < source.length; start += copyChunkBytes) {
    signal?.throwIfAborted();
    copy.set(source.subarray(start, start + copyChunkBytes), start);
    if (source.length > copyChunkBytes) {
      await nextTask();
    }
  }
  return copy;
}

export async function copyWorkerBuffers<K, T extends Uint8Array | Uint8ClampedArray>(
  buffers: ReadonlyMap<K, T>,
  signal?: AbortSignal,
): Promise<Map<K, T>> {
  const owned = new Map<K, T>();
  let copiedThisTask = 0;
  for (const [id, pixels] of buffers) {
    if (copiedThisTask + pixels.byteLength > copyChunkBytes) {
      if (copiedThisTask > 0) await nextTask();
      copiedThisTask = 0;
    }
    owned.set(id, await copyForWorker(pixels, signal));
    if (pixels.byteLength <= copyChunkBytes) copiedThisTask += pixels.byteLength;
  }
  return owned;
}

export function transferBuffers(arrays: Iterable<Uint8Array | Uint8ClampedArray>): Transferable[] {
  return [...new Set(Array.from(arrays, (array) => array.buffer as ArrayBuffer))];
}

export async function runWorkerTask<Request, Response>(
  worker: Worker,
  request: Request,
  transfer: Transferable[],
  signal?: AbortSignal,
): Promise<Response> {
  let rejectOnAbort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    return await new Promise<Response>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<Response>) => resolve(data);
      worker.onerror = () => reject(new Error('Background operation failed'));
      worker.onmessageerror = () =>
        reject(new Error('Background operation response was unreadable'));
      if (signal) {
        rejectOnAbort = () => reject(signal.reason);
        signal.addEventListener('abort', rejectOnAbort, { once: true });
      }
      worker.postMessage(request, transfer);
    });
  } finally {
    if (rejectOnAbort) signal?.removeEventListener('abort', rejectOnAbort);
    worker.terminate();
  }
}
