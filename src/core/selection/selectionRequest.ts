import type { PixelBuffers } from '../compositing/reference';
import type { Document, Rect, Selection } from '../document/types';
import type { Point } from '../geometry/viewport';
import { floodFill, type FloodFillOptions } from './floodFill';
import { border, contract, expand, smooth } from './morphology';
import { rasterizeEllipse, rasterizePolygon, rasterizeRect } from './rasterize';
import {
  combine,
  feather,
  invert,
  selectionFromAlpha,
  isEmpty,
  type SelectionMode,
} from './selection';
import { wandSource, type WandSampleSource } from './wandSource';

export type ModifyKind = 'expand' | 'contract' | 'smooth' | 'feather' | 'border';

export type SelectionShape =
  | { kind: 'rect' | 'ellipse'; rect: Rect; antiAlias: boolean }
  | { kind: 'polygon'; points: readonly Point[]; antiAlias: boolean }
  | { kind: 'wand'; source: WandSampleSource; x: number; y: number; options: FloodFillOptions };

export type SelectionOperation =
  | { kind: 'inverse' }
  | { kind: 'modify'; modifier: ModifyKind; amount: number }
  | { kind: 'shape'; shape: SelectionShape; mode: SelectionMode; featherRadius: number };

export interface SelectionRequest {
  operation: SelectionOperation;
  doc: Document;
  quickMask: Uint8Array | null;
  buffers: PixelBuffers;
}

export type SelectionResult =
  { kind: 'selection'; selection: Selection } | { kind: 'deselect' | 'unchanged' };
export type SelectionResponse = { result: SelectionResult } | { error: string };

export function modifiedSelection(
  selection: Selection,
  kind: ModifyKind,
  amount: number,
): Selection {
  const { width, height, alpha } = selection;
  switch (kind) {
    case 'expand':
      return selectionFromAlpha(width, height, expand(alpha, width, height, amount));
    case 'contract':
      return selectionFromAlpha(width, height, contract(alpha, width, height, amount));
    case 'smooth':
      return selectionFromAlpha(width, height, smooth(alpha, width, height, amount));
    case 'border':
      return selectionFromAlpha(width, height, border(alpha, width, height, amount));
    case 'feather':
      return feather(selection, amount);
  }
}

function rasterize(shape: SelectionShape, doc: Document, buffers: PixelBuffers): Uint8Array | null {
  const { width, height } = doc;
  switch (shape.kind) {
    case 'rect':
      return rasterizeRect(width, height, shape.rect, { antiAlias: shape.antiAlias });
    case 'ellipse':
      return rasterizeEllipse(width, height, shape.rect, { antiAlias: shape.antiAlias });
    case 'polygon':
      return rasterizePolygon(width, height, shape.points, {
        antiAlias: shape.antiAlias,
        fillRule: 'nonzero',
      });
    case 'wand': {
      const rgba = wandSource(doc, buffers, shape.source);
      return rgba ? floodFill(rgba, width, height, shape.x, shape.y, shape.options) : null;
    }
  }
}

export function calculateSelection({
  operation,
  doc,
  quickMask,
  buffers,
}: SelectionRequest): SelectionResult {
  const { width, height } = doc;
  const current = quickMask ? selectionFromAlpha(width, height, quickMask) : doc.selection;
  if (operation.kind === 'inverse') {
    return current && (quickMask || !isEmpty(current))
      ? { kind: 'selection', selection: invert(current) }
      : { kind: 'unchanged' };
  }
  if (operation.kind === 'modify') {
    if (!current || isEmpty(current)) return { kind: 'unchanged' };
    const selection = modifiedSelection(current, operation.modifier, operation.amount);
    return selection.alpha.some((alpha, index) => alpha !== current.alpha[index])
      ? { kind: 'selection', selection }
      : { kind: 'unchanged' };
  }
  const alpha = rasterize(operation.shape, doc, buffers);
  if (!alpha) return { kind: 'unchanged' };
  const shape = selectionFromAlpha(width, height, alpha);
  if (operation.shape.kind === 'polygon' && isEmpty(shape)) {
    return { kind: operation.mode === 'new' ? 'deselect' : 'unchanged' };
  }
  const feathered = operation.featherRadius > 0 ? feather(shape, operation.featherRadius) : shape;
  const selection = combine(
    current && !isEmpty(current) ? current : null,
    feathered,
    operation.mode,
  );
  return { kind: 'selection', selection };
}
