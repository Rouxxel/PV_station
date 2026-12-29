import {
  handleHistoryWorkerRequest,
  type HistoryWorkerRequest,
  type HistoryWorkerResponse,
} from '../core/history/compress';

interface HistoryWorkerScope {
  onmessage: ((event: MessageEvent<HistoryWorkerRequest>) => void) | null;
  postMessage(message: HistoryWorkerResponse, transfer: Transferable[]): void;
}

const scope = globalThis as unknown as HistoryWorkerScope;
scope.onmessage = ({ data }) => {
  const result = handleHistoryWorkerRequest(data);
  scope.postMessage(result, result.ok ? [result.data.buffer as ArrayBuffer] : []);
};
