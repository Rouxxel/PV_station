import { transferBuffers } from '../core/workerTask';
import {
  fileWorkerError,
  handleFileRequest,
  type FileWorkerRequest,
  type FileWorkerResponse,
} from './fileCodecs';

interface FileWorkerScope {
  onmessage: ((event: MessageEvent<FileWorkerRequest>) => void) | null;
  postMessage(message: FileWorkerResponse, transfer: Transferable[]): void;
}

const scope = globalThis as unknown as FileWorkerScope;
scope.onmessage = async ({ data }) => {
  try {
    const value = await handleFileRequest(data);
    const arrays =
      value instanceof Uint8Array
        ? [value]
        : 'buffers' in value
          ? [...value.buffers.values(), ...(value.thumbnail ? [value.thumbnail.pixels] : [])]
          : [value.pixels];
    scope.postMessage({ value }, transferBuffers(arrays));
  } catch (error) {
    scope.postMessage({ error: fileWorkerError(error) }, []);
  }
};
