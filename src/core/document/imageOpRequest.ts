import type { Document, Rect } from './types';
import {
  canvasSize,
  crop,
  flipCanvas,
  imageSize,
  revealAll,
  rotateCanvas,
  trim,
  type BufferSource,
  type CanvasSizeOptions,
  type CropOptions,
  type FlipCanvasAxis,
  type ImageOpResult,
  type ImageSizeOptions,
  type RotateCanvasRotation,
  type TrimOptions,
} from './imageOps';

export type ImageOperation =
  | { kind: 'crop'; rect: Rect; options: CropOptions }
  | { kind: 'resize-image'; options: ImageSizeOptions }
  | { kind: 'resize-canvas'; options: CanvasSizeOptions }
  | { kind: 'rotate'; rotation: RotateCanvasRotation }
  | { kind: 'flip'; axis: FlipCanvasAxis }
  | { kind: 'trim'; options: TrimOptions }
  | { kind: 'reveal-all' };

export interface ImageOpRequest {
  operation: ImageOperation;
  doc: Document;
  buffers: BufferSource;
}

export type ImageOpResponse = { result: ImageOpResult | null } | { error: string };

function calculate({ operation, doc, buffers }: ImageOpRequest): ImageOpResult {
  switch (operation.kind) {
    case 'crop':
      return crop(doc, buffers, operation.rect, operation.options);
    case 'resize-image':
      return imageSize(doc, buffers, operation.options);
    case 'resize-canvas':
      return canvasSize(doc, buffers, operation.options);
    case 'rotate':
      return rotateCanvas(doc, buffers, operation.rotation);
    case 'flip':
      return flipCanvas(doc, buffers, operation.axis);
    case 'trim':
      return trim(doc, buffers, operation.options);
    case 'reveal-all':
      return revealAll(doc, buffers);
  }
}

export function calculateImageOp(request: ImageOpRequest): ImageOpResult | null {
  const { doc, operation } = request;
  let result: ImageOpResult;
  try {
    result = calculate(request);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  const next = result.doc;
  if (next.width !== doc.width || next.height !== doc.height || result.buffers.size > 0)
    return result;
  if (JSON.stringify(next.layers) !== JSON.stringify(doc.layers)) return result;
  if (operation.kind === 'crop') return null;
  if (next.ppi !== doc.ppi || JSON.stringify(next.guides) !== JSON.stringify(doc.guides))
    return result;
  const before = doc.selection;
  const after = next.selection;
  if (!before || !after) return before === after ? null : result;
  if (before === after) return null;
  if (
    before.width !== after.width ||
    before.height !== after.height ||
    JSON.stringify(before.bounds) !== JSON.stringify(after.bounds) ||
    before.alpha.length !== after.alpha.length
  )
    return result;
  return before.alpha.some((alpha, i) => alpha !== after.alpha[i]) ? result : null;
}
