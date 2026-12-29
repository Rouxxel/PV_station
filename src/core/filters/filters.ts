import type { Selection } from '../document/types';

export const SHARPEN_FIELDS = {
  amount: { label: 'Amount', min: 0, max: 500, initial: 100, unit: '%' },
  radius: { label: 'Radius', min: 1, max: 32, initial: 2, unit: 'PX' },
  threshold: { label: 'Threshold', min: 0, max: 255, initial: 2, unit: 'LEVELS' },
} as const;

export const GRAIN_FIELDS = {
  amount: { label: 'Amount', min: 0, max: 100, initial: 25, unit: '%' },
  size: { label: 'Size', min: 1, max: 8, initial: 1, unit: 'PX' },
} as const;

export const FILTER_LABELS = { sharpen: 'Sharpen', grain: 'Grain' } as const;

export type Filter =
  | { kind: 'sharpen'; amount: number; radius: number; threshold: number }
  | { kind: 'grain'; amount: number; size: number; seed: number };

type Pixels = Uint8ClampedArray | Uint8Array;

export interface FilterImage {
  pixels: Pixels;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  selection: Selection | null;
}

function inRange(value: number, { min, max }: { min: number; max: number }): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validFilter(filter: Filter): boolean {
  if (filter.kind === 'sharpen') {
    return (
      inRange(filter.amount, SHARPEN_FIELDS.amount) &&
      inRange(filter.radius, SHARPEN_FIELDS.radius) &&
      inRange(filter.threshold, SHARPEN_FIELDS.threshold)
    );
  }
  return (
    inRange(filter.amount, GRAIN_FIELDS.amount) &&
    inRange(filter.size, GRAIN_FIELDS.size) &&
    inRange(filter.seed, { min: 0, max: 0xffffffff })
  );
}

function selectedArea({ selection, width, height, offsetX, offsetY }: FilterImage) {
  if (!selection) return { left: 0, top: 0, right: width, bottom: height };
  const { bounds } = selection;
  return {
    left: Math.max(0, bounds.x - offsetX),
    top: Math.max(0, bounds.y - offsetY),
    right: Math.min(width, bounds.x + bounds.width - offsetX),
    bottom: Math.min(height, bounds.y + bounds.height - offsetY),
  };
}

function mixByte(original: number, filtered: number, coverage: number): number {
  const bounded = Math.min(255, Math.max(0, filtered));
  return Math.round(original + (bounded - original) * coverage);
}

/** One horizontal box-blur row. RGB sums are weighted by alpha so hidden RGB cannot bleed. */
function sumRow(pixels: Pixels, width: number, y: number, radius: number, out: Int32Array): void {
  const start = y * width * 4;
  const last = start + (width - 1) * 4;
  const firstAlpha = pixels[start + 3]!;
  let a = firstAlpha * radius;
  let r = pixels[start]! * a;
  let g = pixels[start + 1]! * a;
  let b = pixels[start + 2]! * a;
  for (let x = 0; x <= radius; x++) {
    const i = Math.min(last, start + x * 4);
    const weight = pixels[i + 3]!;
    a += weight;
    r += pixels[i]! * weight;
    g += pixels[i + 1]! * weight;
    b += pixels[i + 2]! * weight;
  }
  for (let i = 0; i < width * 4; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = a;
    const add = Math.min(last, start + i + (radius + 1) * 4);
    const remove = Math.max(start, start + i - radius * 4);
    const incoming = pixels[add + 3]!;
    const outgoing = pixels[remove + 3]!;
    a += incoming - outgoing;
    r += pixels[add]! * incoming - pixels[remove]! * outgoing;
    g += pixels[add + 1]! * incoming - pixels[remove + 1]! * outgoing;
    b += pixels[add + 2]! * incoming - pixels[remove + 2]! * outgoing;
  }
}

function sharpen(
  image: FilterImage,
  out: Pixels,
  filter: Extract<Filter, { kind: 'sharpen' }>,
  area: ReturnType<typeof selectedArea>,
): boolean {
  const { pixels, width, height, selection, offsetX, offsetY } = image;
  const { left, right, top, bottom } = area;
  const { amount, radius, threshold } = filter;
  const strength = amount / 100;
  // Rolling vertical box sums need only 2r+1 horizontally blurred rows, even for a 4K layer.
  // Border samples repeat the nearest edge. At the maximum radius, sums fit signed 32-bit.
  const stride = width * 4;
  const rows = Array.from({ length: radius * 2 + 1 }, () => new Int32Array(stride));
  const vertical = new Int32Array(stride);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    sumRow(pixels, width, Math.max(0, Math.min(height - 1, top - radius + i)), radius, row);
    for (let c = 0; c < stride; c++) vertical[c] = vertical[c]! + row[c]!;
  }
  const coverageMask = selection?.alpha;
  let changed = false;
  let nextRow = 0;
  for (let y = top; y < bottom; y++) {
    const maskRow = (y + offsetY) * (selection?.width ?? 0) + offsetX;
    for (let x = left; x < right; x++) {
      const col = x * 4;
      const i = y * stride + col;
      if (pixels[i + 3] === 0) continue;
      const coverage = coverageMask ? coverageMask[maskRow + x]! / 255 : 1;
      if (coverage === 0) continue;
      const inverseWeight = 1 / vertical[col + 3]!;
      for (let c = 0; c < 3; c++) {
        const original = pixels[i + c]!;
        const detail = original - vertical[col + c]! * inverseWeight;
        if (Math.abs(detail) <= threshold) continue;
        const result = mixByte(original, original + detail * strength, coverage);
        out[i + c] = result;
        if (result !== original) changed = true;
      }
    }
    if (y + 1 === bottom) break;
    const row = rows[nextRow]!;
    for (let c = 0; c < stride; c++) vertical[c] = vertical[c]! - row[c]!;
    sumRow(pixels, width, Math.min(height - 1, y + radius + 1), radius, row);
    for (let c = 0; c < stride; c++) vertical[c] = vertical[c]! + row[c]!;
    nextRow = (nextRow + 1) % rows.length;
  }
  return changed;
}

/** Stateless, layer-local lattice samples. Two bytes form a centered triangular distribution. */
function grainSample(x: number, rowSeed: number): number {
  let value = Math.imul(x, 0x9e3779b1) ^ rowSeed;
  value = Math.imul(value ^ (value >>> 16), 0x21f0aaad);
  value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
  value ^= value >>> 15;
  return ((value & 255) + ((value >>> 8) & 255) - 255) / 255;
}

function grain(
  image: FilterImage,
  out: Pixels,
  filter: Extract<Filter, { kind: 'grain' }>,
  area: ReturnType<typeof selectedArea>,
): boolean {
  const { pixels, width, selection, offsetX, offsetY } = image;
  const { left, right, top, bottom } = area;
  const { amount, size, seed } = filter;
  const strength = 64 * (amount / 100);
  const coverageMask = selection?.alpha;
  const samples = new Float64Array(Math.ceil(right / size) + 1);
  let changed = false;
  for (let y = top; y < bottom; y++) {
    const gridY = Math.floor(y / size);
    const verticalMix = (y % size) / size;
    const rowSeed = seed ^ Math.imul(gridY, 0x85ebca77);
    const nextSeed = seed ^ Math.imul(gridY + 1, 0x85ebca77);
    // Interpolate a row of lattice samples vertically first, then sample it horizontally.
    if (size > 1) {
      for (let x = Math.floor(left / size); x < samples.length; x++) {
        const first = grainSample(x, rowSeed);
        samples[x] = first + (grainSample(x, nextSeed) - first) * verticalMix;
      }
    }
    const maskRow = (y + offsetY) * (selection?.width ?? 0) + offsetX;
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4;
      if (pixels[i + 3] === 0) continue;
      const coverage = coverageMask ? coverageMask[maskRow + x]! / 255 : 1;
      if (coverage === 0) continue;
      let noise: number;
      if (size === 1) {
        noise = grainSample(x, rowSeed);
      } else {
        const gridX = Math.floor(x / size);
        const first = samples[gridX]!;
        noise = first + (samples[gridX + 1]! - first) * ((x % size) / size);
      }
      const delta = noise * strength;
      for (let c = 0; c < 3; c++) {
        const original = pixels[i + c]!;
        const result = mixByte(original, original + delta, coverage);
        out[i + c] = result;
        if (result !== original) changed = true;
      }
    }
  }
  return changed;
}

/** Returns replacement bytes, or null for a no-op. Inputs, including the selection, are immutable. */
export function filterPixels(image: FilterImage, filter: Filter): Pixels | null {
  const { pixels, width, height, offsetX, offsetY } = image;
  if (
    !validFilter(filter) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    !Number.isSafeInteger(offsetX) ||
    !Number.isSafeInteger(offsetY) ||
    pixels.length !== width * height * 4
  ) {
    throw new RangeError('Invalid filter parameters or image dimensions');
  }
  const area = selectedArea(image);
  if (filter.amount === 0 || area.left >= area.right || area.top >= area.bottom) return null;
  const out = pixels.slice();
  const changed =
    filter.kind === 'sharpen' ? sharpen(image, out, filter, area) : grain(image, out, filter, area);
  return changed ? out : null;
}
