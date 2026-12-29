import { describe, expect, it } from 'vitest';
import { selectionFromAlpha } from '../selection/selection';
import { filterPixels, type Filter, type FilterImage } from './filters';

function grayscale(levels: number[], alpha = 255): Uint8ClampedArray {
  return new Uint8ClampedArray(levels.flatMap((value) => [value, value, value, alpha]));
}

const sharpen = { kind: 'sharpen', amount: 100, radius: 1, threshold: 0 } as const;
const grain = { kind: 'grain', amount: 100, size: 1, seed: 0 } as const;

function strip(levels: number[]): FilterImage {
  return {
    pixels: grayscale(levels),
    width: levels.length,
    height: 1,
    offsetX: 0,
    offsetY: 0,
    selection: null,
  };
}

describe('Sharpen', () => {
  it('adds detail from the edge-clamped blur, away from the original pixels', () => {
    const image = strip([50, 100, 150]);
    expect(filterPixels(image, sharpen)).toEqual(grayscale([33, 100, 167]));
    expect(image.pixels).toEqual(grayscale([50, 100, 150]));
    expect(filterPixels(image, { ...sharpen, threshold: 17 })).toBeNull();
    expect(filterPixels(image, { ...sharpen, amount: 0 })).toBeNull();
    expect(filterPixels(image, { ...sharpen, radius: 2 })).toEqual(grayscale([20, 100, 180]));
    expect(filterPixels(image, { ...sharpen, amount: 200 })).toEqual(grayscale([17, 100, 183]));
  });

  it('weights neighbors by opacity, ignores hidden RGB and preserves alpha', () => {
    const image = {
      ...strip([40, 100, 250]),
      pixels: new Uint8ClampedArray([40, 40, 40, 255, 100, 100, 100, 128, 250, 250, 250, 0]),
    };
    expect(filterPixels(image, sharpen)).toEqual(
      new Uint8ClampedArray([28, 28, 28, 255, 140, 140, 140, 128, 250, 250, 250, 0]),
    );
  });

  it('uses vertical neighborhoods and replicates edges on a single-pixel-wide layer', () => {
    const image = { ...strip([50, 100, 150]), width: 1, height: 3 };
    expect(filterPixels(image, sharpen)).toEqual(grayscale([33, 100, 167]));
    expect(filterPixels(strip([120]), { ...sharpen, radius: 32 })).toBeNull();
  });

  it('applies fractional coverage to the clamped color', () => {
    const image = {
      ...strip([10, 100, 240]),
      selection: selectionFromAlpha(3, 1, new Uint8Array([128, 0, 128])),
    };
    expect(filterPixels(image, { ...sharpen, amount: 500 })).toEqual(grayscale([5, 100, 248]));
  });
});

describe('Grain', () => {
  it('uses the full unsigned seed range reproducibly and adjusts grain size', () => {
    const image = strip(Array<number>(32).fill(128));
    const result = filterPixels(image, grain);
    expect(result).not.toBeNull();
    expect(filterPixels(image, grain)).toEqual(result);
    expect(filterPixels(image, { ...grain, seed: 0xffffffff })).not.toEqual(result);
    expect(filterPixels(image, { ...grain, size: 5 })).not.toEqual(result);
    expect(filterPixels(image, { ...grain, amount: 0 })).toBeNull();

    const alpha = 170;
    const withAlpha = { ...image, pixels: grayscale(Array<number>(32).fill(128), alpha) };
    const filtered = filterPixels(withAlpha, grain)!;
    for (let i = 0; i < filtered.length; i += 4) {
      expect(filtered.slice(i, i + 4)).toEqual(
        new Uint8ClampedArray([result![i]!, result![i]!, result![i]!, alpha]),
      );
    }
  });

  it('keeps layer-local noise fixed when the layer moves or a selection changes', () => {
    const image = strip(Array<number>(7).fill(128));
    const full = filterPixels(image, grain)!;
    const selected = {
      ...image,
      offsetX: -2,
      offsetY: 1,
      selection: selectionFromAlpha(4, 2, new Uint8Array([0, 0, 0, 0, 255, 0, 128, 255])),
    };
    const sparse = filterPixels(selected, grain)!;
    expect(sparse).toEqual(grayscale([128, 128, full[8]!, 128, 139, full[20]!, 128]));
    expect(filterPixels({ ...selected, offsetY: -2 }, grain)).toBeNull();
    expect(filterPixels({ ...image, offsetX: 40, offsetY: -10 }, grain)).toEqual(full);
    expect(
      filterPixels({ ...image, pixels: grayscale(Array<number>(7).fill(128), 0) }, grain),
    ).toBeNull();
  });
});

it.each<Filter>([
  { ...sharpen, radius: 33 },
  { ...sharpen, threshold: 1.5 },
  { ...grain, size: NaN },
  { ...grain, seed: -1 },
])('rejects invalid filter parameters: %j', (filter) => {
  expect(() => filterPixels(strip([77]), filter)).toThrow(RangeError);
});

it('rejects fractional layer dimensions and offsets even for matching buffer lengths', () => {
  expect(() => filterPixels({ ...strip([120, 120, 120]), width: 1.5, height: 2 }, sharpen)).toThrow(
    RangeError,
  );
  expect(() => filterPixels({ ...strip([120]), offsetY: 0.5 }, grain)).toThrow(RangeError);
});
