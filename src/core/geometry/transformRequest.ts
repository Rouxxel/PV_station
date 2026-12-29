import type { Selection } from '../document/types';
import { transformMatrix } from './transform';
import { liftSource, renderTransform, transformedSelection } from './transformPixels';

export type TransformRequest =
  | {
      kind: 'lift';
      pixels: Parameters<typeof liftSource>[0];
      layer: Parameters<typeof liftSource>[1];
      selection: Selection | null;
    }
  | ({ kind: 'render'; selection: Selection | null } & Parameters<typeof renderTransform>[0]);

export type RenderedTransform = ReturnType<typeof renderTransform> & {
  selection: Selection | null;
};
export type TransformResult =
  | { kind: 'lift'; value: ReturnType<typeof liftSource> }
  | { kind: 'render'; value: RenderedTransform };
export type TransformResponse = TransformResult | { kind: 'error'; message: string };

export function handleTransformRequest(request: TransformRequest): TransformResult {
  if (request.kind === 'lift') {
    return { kind: 'lift', value: liftSource(request.pixels, request.layer, request.selection) };
  }
  const pixels = renderTransform(request);
  const selection = request.selection
    ? transformedSelection(request.selection, transformMatrix(request.sourceRect, request.fields))
    : null;
  return { kind: 'render', value: { ...pixels, selection } };
}
