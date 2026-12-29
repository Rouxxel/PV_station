import { transferBuffers } from '../workerTask';
import { calculateImageOp, type ImageOpRequest, type ImageOpResponse } from './imageOpRequest';

interface ImageOpScope {
  onmessage: ((event: MessageEvent<ImageOpRequest>) => void) | null;
  postMessage(message: ImageOpResponse, transfer: Transferable[]): void;
}

const scope = globalThis as unknown as ImageOpScope;
scope.onmessage = ({ data }) => {
  try {
    const result = calculateImageOp(data);
    const owned = result ? [...result.buffers.values()] : [];
    if (result?.doc.selection) owned.push(result.doc.selection.alpha);
    scope.postMessage({ result }, transferBuffers(owned));
  } catch (error) {
    scope.postMessage({ error: String(error) }, []);
  }
};
