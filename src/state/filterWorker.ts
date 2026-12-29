import { filterPixels, type Filter, type FilterImage } from '../core/filters/filters';

export interface FilterWork {
  image: FilterImage;
  filter: Filter;
}

type Pixels = FilterImage['pixels'];

export type FilterReply = { ok: true; pixels: Pixels | null } | { ok: false };

const COPY_CHUNK_BYTES = 4 * 1024 * 1024;

/** Transfers only private copies. Bound copying per task so a large layer can still be cancelled. */
async function copyBytes<T extends Pixels>(source: T, copy: T, signal: AbortSignal): Promise<T> {
  for (let offset = 0; offset < source.length; offset += COPY_CHUNK_BYTES) {
    signal.throwIfAborted();
    copy.set(source.subarray(offset, offset + COPY_CHUNK_BYTES), offset);
    if (offset + COPY_CHUNK_BYTES < source.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  return copy;
}

export async function runFilterWorker(
  image: FilterImage,
  filter: Filter,
  signal: AbortSignal,
): Promise<Pixels | null> {
  signal.throwIfAborted();
  // The state tests run without a browser. In the app, a worker failure is recoverable via retry.
  if (typeof window === 'undefined') return filterPixels(image, filter);

  const { pixels, selection } = image;
  const pixelCopy = await copyBytes(
    pixels,
    pixels instanceof Uint8ClampedArray
      ? new Uint8ClampedArray(pixels.length)
      : new Uint8Array(pixels.length),
    signal,
  );
  const alpha = selection
    ? await copyBytes(selection.alpha, new Uint8Array(selection.alpha.length), signal)
    : null;
  signal.throwIfAborted();

  const worker = new Worker(new URL('./filter.worker.ts', import.meta.url), { type: 'module' });
  const work: FilterWork = {
    image: {
      ...image,
      pixels: pixelCopy,
      selection: selection && alpha ? { ...selection, alpha } : null,
    },
    filter,
  };
  const transfer = [pixelCopy.buffer as ArrayBuffer];
  if (alpha) transfer.push(alpha.buffer as ArrayBuffer);

  let abort = () => {};
  try {
    return await new Promise<Pixels | null>((resolve, reject) => {
      const fail = () => reject(new Error('The filter could not be processed.'));
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = ({ data }: MessageEvent<FilterReply>) => {
        if (data.ok) resolve(data.pixels);
        else fail();
      };
      worker.postMessage(work, transfer);
    });
  } finally {
    signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}
