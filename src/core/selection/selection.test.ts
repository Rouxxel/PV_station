import { describe, expect, it } from 'vitest';
import type { Selection } from '../document/types';
import { rasterizeRect } from './rasterize';
import {
  boxSizesForGauss,
  combine,
  computeBounds,
  createEmptySelection,
  createFullSelection,
  feather,
  invert,
  isEmpty,
  selectionFromAlpha,
} from './selection';

const EMPTY = { x: 0, y: 0, width: 0, height: 0 };

function sel(width: number, height: number, values: number[]): Selection {
  return selectionFromAlpha(width, height, Uint8Array.from(values));
}

function mass(selection: Selection): number {
  let total = 0;
  for (const v of selection.alpha) total += v;
  return total;
}

describe('creation and bounds', () => {
  it('creates empty and full selections', () => {
    const empty = createEmptySelection(4, 3);
    expect(empty.alpha).toEqual(new Uint8Array(12));
    expect(empty.bounds).toEqual(EMPTY);
    expect(isEmpty(empty)).toBe(true);

    const full = createFullSelection(4, 3);
    expect(full.alpha).toEqual(new Uint8Array(12).fill(255));
    expect(full.bounds).toEqual({ x: 0, y: 0, width: 4, height: 3 });
    expect(isEmpty(full)).toBe(false);
    expect(isEmpty(null)).toBe(true);
  });

  it('computes tight bounds of non-zero coverage, or null', () => {
    // prettier-ignore
    const alpha = Uint8Array.from([
      0, 0, 0, 0, 0,
      0, 0, 1, 0, 0,
      0, 9, 0, 0, 0,
      0, 0, 0, 0, 3,
      0, 0, 0, 0, 0,
    ]);
    expect(computeBounds(alpha, 5, 5)).toEqual({ x: 1, y: 1, width: 4, height: 3 });
    expect(computeBounds(new Uint8Array(25), 5, 5)).toBeNull();
    expect(selectionFromAlpha(5, 5, alpha).bounds).toEqual({ x: 1, y: 1, width: 4, height: 3 });
    expect(selectionFromAlpha(5, 5, new Uint8Array(25)).bounds).toEqual(EMPTY);
  });

  it('rejects mismatched alpha lengths and invalid sizes', () => {
    expect(() => selectionFromAlpha(3, 3, new Uint8Array(8))).toThrow(RangeError);
    expect(() => createEmptySelection(-1, 3)).toThrow(RangeError);
  });
});

describe('combine', () => {
  // Normalised: a = [0, ~0.5, 1, 1], b = [1, 1, ~0.5, 0].
  const a = sel(4, 1, [0, 128, 255, 255]);
  const b = sel(4, 1, [255, 255, 128, 0]);

  it('new replaces with a copy of the shape', () => {
    const out = combine(a, b, 'new');
    expect(Array.from(out.alpha)).toEqual([255, 255, 128, 0]);
    expect(out.alpha).not.toBe(b.alpha);
    expect(out.bounds).toEqual({ x: 0, y: 0, width: 3, height: 1 });
  });

  it('add takes the maximum', () => {
    const out = combine(a, b, 'add');
    expect(Array.from(out.alpha)).toEqual([255, 255, 255, 255]);
    expect(out.bounds).toEqual({ x: 0, y: 0, width: 4, height: 1 });
  });

  it('subtract multiplies by the inverse coverage: a · (1 − b)', () => {
    const out = combine(a, b, 'subtract');
    // 255 · (255 − 128) / 255 = 127.
    expect(Array.from(out.alpha)).toEqual([0, 0, 127, 255]);
    expect(out.bounds).toEqual({ x: 2, y: 0, width: 2, height: 1 });
  });

  it('intersect takes the minimum', () => {
    const out = combine(a, b, 'intersect');
    expect(Array.from(out.alpha)).toEqual([0, 128, 128, 0]);
    expect(out.bounds).toEqual({ x: 1, y: 0, width: 2, height: 1 });
  });

  it('works on 2D fixtures with disjoint and overlapping bounds', () => {
    const left = selectionFromAlpha(
      6,
      4,
      rasterizeRect(6, 4, { x: 0, y: 0, width: 3, height: 4 }, { antiAlias: false }),
    );
    const top = selectionFromAlpha(
      6,
      4,
      rasterizeRect(6, 4, { x: 1, y: 0, width: 5, height: 2 }, { antiAlias: false }),
    );
    const far = selectionFromAlpha(
      6,
      4,
      rasterizeRect(6, 4, { x: 5, y: 3, width: 1, height: 1 }, { antiAlias: false }),
    );
    expect(combine(left, top, 'add').bounds).toEqual({ x: 0, y: 0, width: 6, height: 4 });
    expect(combine(left, top, 'intersect').bounds).toEqual({ x: 1, y: 0, width: 2, height: 2 });
    const cut = combine(left, top, 'subtract');
    expect(cut.bounds).toEqual({ x: 0, y: 0, width: 3, height: 4 });
    expect(cut.alpha[0]).toBe(255);
    expect(cut.alpha[1]).toBe(0);
    expect(cut.alpha[2 * 6 + 2]).toBe(255);
    expect(isEmpty(combine(left, far, 'intersect'))).toBe(true);
    expect(combine(left, far, 'subtract').alpha).toEqual(left.alpha);
  });

  it('treats a null base as empty', () => {
    expect(Array.from(combine(null, b, 'add').alpha)).toEqual([255, 255, 128, 0]);
    expect(Array.from(combine(null, b, 'new').alpha)).toEqual([255, 255, 128, 0]);
    expect(isEmpty(combine(null, b, 'subtract'))).toBe(true);
    expect(isEmpty(combine(null, b, 'intersect'))).toBe(true);
  });

  it('never mutates its inputs and rejects mismatched sizes', () => {
    const aCopy = a.alpha.slice();
    const bCopy = b.alpha.slice();
    for (const mode of ['new', 'add', 'subtract', 'intersect'] as const) {
      const out = combine(a, b, mode);
      expect(out).not.toBe(a);
      expect(out.alpha).not.toBe(a.alpha);
      expect(out.alpha).not.toBe(b.alpha);
    }
    expect(a.alpha).toEqual(aCopy);
    expect(b.alpha).toEqual(bCopy);
    expect(() => combine(a, createEmptySelection(2, 2), 'add')).toThrow(RangeError);
  });
});

describe('invert', () => {
  it('inverts coverage and recomputes bounds', () => {
    const s = sel(3, 2, [0, 255, 0, 0, 100, 0]);
    const inv = invert(s);
    expect(Array.from(inv.alpha)).toEqual([255, 0, 255, 255, 155, 255]);
    expect(inv.bounds).toEqual({ x: 0, y: 0, width: 3, height: 2 });
    expect(invert(inv).alpha).toEqual(s.alpha);
    expect(s.alpha[1]).toBe(255);
    expect(invert(createFullSelection(3, 2)).bounds).toEqual(EMPTY);
  });
});

describe('feather', () => {
  function square(): Selection {
    return selectionFromAlpha(
      100,
      100,
      rasterizeRect(100, 100, { x: 40, y: 40, width: 20, height: 20 }, { antiAlias: false }),
    );
  }

  it('radius 0 is the identity (as a new object)', () => {
    const s = square();
    const out = feather(s, 0);
    expect(out).not.toBe(s);
    expect(out.alpha).not.toBe(s.alpha);
    expect(out.alpha).toEqual(s.alpha);
    expect(out.bounds).toEqual(s.bounds);
  });

  it('softens edges while approximately preserving mass', () => {
    const s = square();
    const before = s.alpha.slice();
    const out = feather(s, 5);
    expect(s.alpha).toEqual(before);
    expect(Math.abs(mass(out) - mass(s)) / mass(s)).toBeLessThan(0.005);
    // The edge drops to about half, coverage spreads
    // outwards and the result stays symmetric.
    // Gaussian reference at the centre (10 px = 2σ from each edge): 255 · (2Φ(2) − 1)² ≈ 232.
    expect(Math.abs(out.alpha[50 * 100 + 50]! - 232)).toBeLessThanOrEqual(8);
    expect(Math.abs(out.alpha[50 * 100 + 40]! - 128)).toBeLessThan(15);
    expect(out.alpha[50 * 100 + 36]).toBeGreaterThan(0);
    expect(out.alpha[50 * 100 + 36]).toBe(out.alpha[50 * 100 + 63]);
    expect(out.alpha[36 * 100 + 50]).toBe(out.alpha[50 * 100 + 36]);
    expect(out.bounds.x).toBeLessThan(40);
    expect(out.bounds.width).toBeGreaterThan(20);
    expect(out.bounds).toEqual(computeBounds(out.alpha, 100, 100));
  });

  it('keeps a full selection full (edges clamp) and clamps the radius', () => {
    const full = createFullSelection(30, 20);
    expect(feather(full, 8).alpha).toEqual(full.alpha);
    const s = square();
    expect(feather(s, 1000).alpha).toEqual(feather(s, 250).alpha);
    expect(feather(createEmptySelection(10, 10), 4).bounds).toEqual(EMPTY);
  });

  it('chooses box sizes whose variances add up to σ²', () => {
    for (const sigma of [1, 2.5, 5, 17, 250]) {
      const sizes = boxSizesForGauss(sigma);
      expect(sizes).toHaveLength(3);
      for (const size of sizes) expect(size % 2).toBe(1);
      const variance = sizes.reduce((total, w) => total + (w * w - 1) / 12, 0);
      expect(Math.abs(variance - sigma * sigma) / (sigma * sigma)).toBeLessThan(0.35);
    }
    expect(boxSizesForGauss(0.2)).toEqual([1, 1, 1]);
  });
});
