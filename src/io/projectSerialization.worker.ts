import { serializeProject } from '../core/project/format';
import { pngCodec } from './pngCodecAdapter';
import type { RecoverySerializeRequest, RecoverySerializeResponse } from './projectSerialization';

interface SerializationWorkerScope {
  onmessage: ((event: MessageEvent<RecoverySerializeRequest>) => void) | null;
  postMessage(message: RecoverySerializeResponse, transfer: Transferable[]): void;
}

const scope = globalThis as unknown as SerializationWorkerScope;
scope.onmessage = async ({ data: { doc, buffers, app } }) => {
  try {
    const bytes = await serializeProject(doc, buffers, pngCodec, { app });
    scope.postMessage({ bytes }, [bytes.buffer as ArrayBuffer]);
  } catch (error) {
    scope.postMessage({ error: String(error) }, []);
  }
};
