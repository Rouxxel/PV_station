import type { Selection } from '../document/types';
import { selectionOutline } from './outline';

interface Scope {
  onmessage: ((event: MessageEvent<Selection>) => void) | null;
  postMessage(vertices: Float32Array, transfer: Transferable[]): void;
}
const scope = globalThis as unknown as Scope;
scope.onmessage = ({ data }) => {
  const vertices = selectionOutline(data);
  scope.postMessage(vertices, [vertices.buffer]);
};
