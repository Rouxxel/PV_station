import { filterPixels } from '../core/filters/filters';
import type { FilterWork, FilterReply } from './filterWorker';

interface WorkerScope {
  onmessage: ((event: MessageEvent<FilterWork>) => void) | null;
  postMessage(reply: FilterReply, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = ({ data }) => {
  try {
    const pixels = filterPixels(data.image, data.filter);
    scope.postMessage({ ok: true, pixels }, pixels ? [pixels.buffer as ArrayBuffer] : []);
  } catch {
    scope.postMessage({ ok: false });
  }
};
