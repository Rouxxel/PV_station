import { transferBuffers } from '../workerTask';
import {
  handleTransformRequest,
  type TransformRequest,
  type TransformResponse,
} from './transformRequest';
interface Scope {
  onmessage: ((event: MessageEvent<TransformRequest>) => void) | null;
  postMessage(message: TransformResponse, transfer: Transferable[]): void;
}
const scope = globalThis as unknown as Scope;
scope.onmessage = ({ data }) => {
  try {
    const result = handleTransformRequest(data);
    const arrays: (Uint8Array | Uint8ClampedArray)[] = [];
    if (result.kind === 'lift' && result.value) {
      arrays.push(result.value.pixels);
      if (result.value.base) arrays.push(result.value.base);
    }
    if (result.kind === 'render') {
      arrays.push(result.value.pixels);
      if (result.value.selection) arrays.push(result.value.selection.alpha);
    }
    scope.postMessage(result, transferBuffers(arrays));
  } catch (error) {
    scope.postMessage({ kind: 'error', message: String(error) }, []);
  }
};
