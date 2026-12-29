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

/** Update the vertical box sums with the bottom row entering and the top row leaving. */
function advanceVertical(pixels: Pixels, added: number, removed: number, sums: Int32Array): void {
  for (let i = 0; i < sums.length; i += 4) {
    const incoming = pixels[added + i + 3]!;
    const outgoing = pixels[removed + i + 3]!;
    sums[i] = sums[i]! + pixels[added + i]! * incoming - pixels[removed + i]! * outgoing;
    sums[i + 1] =
      sums[i + 1]! + pixels[added + i + 1]! * incoming - pixels[removed + i + 1]! * outgoing;
    sums[i + 2] =
      sums[i + 2]! + pixels[added + i + 2]! * incoming - pixels[removed + i + 2]! * outgoing;
    sums[i + 3] = sums[i + 3]! + incoming - outgoing;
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
  const stride = width * 4;
  // Sum the alpha-weighted box vertically first, then roll the horizontal window over that
  // single row of sums. Integer sums make the order of these passes immaterial to rounding.
  const vertical = new Int32Array(stride);
  for (let dy = -radius; dy <= radius; dy++) {
    const row = Math.max(0, Math.min(height - 1, top + dy)) * stride;
    for (let j = 0; j < stride; j += 4) {
      const a = pixels[row + j + 3]!;
      vertical[j] = vertical[j]! + pixels[row + j]! * a;
      vertical[j + 1] = vertical[j + 1]! + pixels[row + j + 1]! * a;
      vertical[j + 2] = vertical[j + 2]! + pixels[row + j + 2]! * a;
      vertical[j + 3] = vertical[j + 3]! + a;
    }
  }
  const coverageMask = selection?.alpha;
  let changed = false;
  for (let y = top; y < bottom; y++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      const col = Math.max(0, Math.min(width - 1, left + dx)) * 4;
      r += vertical[col]!;
      g += vertical[col + 1]!;
      b += vertical[col + 2]!;
      a += vertical[col + 3]!;
    }
    const maskRow = (y + offsetY) * (selection?.width ?? 0) + offsetX;
    const pixelRow = y * stride;
    for (let x = left; x < right; x++) {
      const i = pixelRow + x * 4;
      if (pixels[i + 3] !== 0) {
        const coverage = coverageMask ? coverageMask[maskRow + x]! / 255 : 1;
        if (coverage !== 0) {
          const inverseWeight = 1 / a;
          const red = pixels[i]!;
          const redDetail = red - r * inverseWeight;
          if (Math.abs(redDetail) > threshold) {
            const result = mixByte(red, red + redDetail * strength, coverage);
            out[i] = result;
            if (result !== red) changed = true;
          }
          const green = pixels[i + 1]!;
          const greenDetail = green - g * inverseWeight;
          if (Math.abs(greenDetail) > threshold) {
            const result = mixByte(green, green + greenDetail * strength, coverage);
            out[i + 1] = result;
            if (result !== green) changed = true;
          }
          const blue = pixels[i + 2]!;
          const blueDetail = blue - b * inverseWeight;
          if (Math.abs(blueDetail) > threshold) {
            const result = mixByte(blue, blue + blueDetail * strength, coverage);
            out[i + 2] = result;
            if (result !== blue) changed = true;
          }
        }
      }
      const add = Math.min(width - 1, x + radius + 1) * 4;
      const remove = Math.max(0, x - radius) * 4;
      r += vertical[add]! - vertical[remove]!;
      g += vertical[add + 1]! - vertical[remove + 1]!;
      b += vertical[add + 2]! - vertical[remove + 2]!;
      a += vertical[add + 3]! - vertical[remove + 3]!;
    }
    if (y + 1 === bottom) break;
    advanceVertical(
      pixels,
      Math.min(height - 1, y + radius + 1) * stride,
      Math.max(0, y - radius) * stride,
      vertical,
    );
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
