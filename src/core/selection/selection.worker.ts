import { transferBuffers } from '../workerTask';
import {
  calculateSelection,
  type SelectionRequest,
  type SelectionResponse,
} from './selectionRequest';

interface SelectionScope {
  onmessage: ((event: MessageEvent<SelectionRequest>) => void) | null;
  postMessage(message: SelectionResponse, transfer: Transferable[]): void;
}

const scope = globalThis as unknown as SelectionScope;
scope.onmessage = ({ data }) => {
  try {
    const result = calculateSelection(data);
    scope.postMessage(
      { result },
      transferBuffers(result.kind === 'selection' ? [result.selection.alpha] : []),
    );
  } catch (error) {
    scope.postMessage({ error: String(error) }, []);
  }
};
