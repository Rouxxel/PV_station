import type { BufferId, Document } from '../core/document/types';
import { serializeProject, type PixelData } from '../core/project/format';
import { pngCodec } from './pngCodecAdapter';

export interface RecoverySerializeRequest {
  doc: Document;
  buffers: ReadonlyMap<BufferId, PixelData>;
  app: string;
}

export type RecoverySerializeResponse = { bytes: Uint8Array } | { error: string };

// Live editor buffers remain attached. Copy at most 2 MiB per task before transferring ownership.
const COPY_CHUNK_BYTES = 2 * 1024 * 1024;

export async function serializeRecoveryProject(
  doc: Document,
  buffers: ReadonlyMap<BufferId, PixelData>,
  app: string,
): Promise<Uint8Array> {
  // Node tests have no browser Worker. Actual worker failures propagate for the next autosave to retry.
  if (typeof Worker === 'undefined') return serializeProject(doc, buffers, pngCodec, { app });

  const copies = new Map<BufferId, PixelData>();
  const transferable: ArrayBuffer[] = [];
  for (const [id, pixels] of buffers) {
    const copy = new Uint8Array(pixels.length);
    for (let start = 0; start < pixels.length; start += COPY_CHUNK_BYTES) {
      copy.set(pixels.subarray(start, start + COPY_CHUNK_BYTES), start);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    copies.set(id, copy);
    transferable.push(copy.buffer);
  }

  const worker = new Worker(new URL('./projectSerialization.worker.ts', import.meta.url), {
    type: 'module',
  });
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<RecoverySerializeResponse>) => {
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.bytes);
      };
      worker.onerror = () => reject(new Error('Recovery serialization worker failed'));
      worker.onmessageerror = () =>
        reject(new Error('Recovery serialization worker response could not be read'));
      // Selections are not part of the project format; a large selection must not be cloned.
      const request: RecoverySerializeRequest = {
        doc: { ...doc, selection: null },
        buffers: copies,
        app,
      };
      worker.postMessage(request, transferable);
    });
  } finally {
    worker.terminate();
  }
}
