// Small deterministic builders for compositing fixtures: layers, documents and
// straight RGBA8 / r8 buffers.

import type {
  AdjustmentLayer,
  BufferId,
  Document,
  GroupLayer,
  Layer,
  PixelLayer,
} from '../../../core/document/types';

export type Rgba8 = readonly [number, number, number, number];

export function pixelLayer(
  id: string,
  overrides: Partial<Omit<PixelLayer, 'kind' | 'id'>> = {},
): PixelLayer {
  return {
    kind: 'pixel',
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: `${id}-pixels`,
    width: 1,
    height: 1,
    offsetX: 0,
    offsetY: 0,
    ...overrides,
  };
}

export function groupLayer(id: string, children: Layer[] = []): GroupLayer {
  return {
    kind: 'group',
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'pass-through',
    children,
    collapsed: false,
  };
}

export function adjustmentLayer(id: string): AdjustmentLayer {
  return {
    kind: 'adjustment',
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    adjustment: { type: 'exposure', params: { exposure: 0, offset: 0, gamma: 1 } },
  };
}

export function documentOf(width: number, height: number, layers: Layer[]): Document {
  return {
    id: 'doc',
    name: 'fixture',
    width,
    height,
    ppi: 72,
    layers,
    activeLayerId: null,
    selectedLayerIds: [],
    selection: null,
    guides: [],
    guidesLocked: false,
    colorSpace: 'srgb-8',
  };
}

/** A `width×height` RGBA8 buffer filled with one straight colour. */
export function solidRgba(width: number, height: number, rgba: Rgba8): Uint8ClampedArray {
  const buffer = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buffer.length; i += 4) buffer.set(rgba, i);
  return buffer;
}

/** An RGBA8 buffer from explicit pixels, row-major. */
export function rgbaPixels(pixels: readonly Rgba8[]): Uint8ClampedArray {
  const buffer = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach((pixel, index) => buffer.set(pixel, index * 4));
  return buffer;
}

/** An r8 mask buffer from explicit values, row-major. */
export function maskValues(values: readonly number[]): Uint8Array {
  return Uint8Array.from(values);
}

export function buffersOf(
  entries: Record<BufferId, Uint8ClampedArray | Uint8Array>,
): Map<BufferId, Uint8ClampedArray | Uint8Array> {
  return new Map(Object.entries(entries));
}
