import { describe, expect, it } from 'vitest';
import { border, contract, expand } from '../selection/morphology';
import {
  clampStrokeWidth,
  coverageBounds,
  extractBlock,
  fillBlockReference,
  fillGrey,
  pasteBlock,
  strokeCoverage,
  type FillBlock,
} from './fillReference';

function rgbaBlock(width: number, height: number, pixel: readonly number[]): FillBlock {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set(pixel, i * 4);
  return { pixels, width, height, channels: 4 };
}

function rectMask(size: number, x0: number, y0: number, x1: number, y1: number): Uint8Array {
  const mask = new Uint8Array(size * size);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask[y * size + x] = 255;
  return mask;
}

describe('fillBlockReference', () => {
  it('fills an opaque target with the exact colour at full opacity', () => {
    const out = fillBlockReference(rgbaBlock(2, 1, [10, 20, 30, 255]), null, {
      color: [200, 100, 50],
      opacity: 1,
      blendMode: 'normal',
    });
    expect([...out]).toEqual([200, 100, 50, 255, 200, 100, 50, 255]);
  });

  it('keeps pixels with coverage 0 byte-exact and returns a new array', () => {
    const block = rgbaBlock(2, 1, [10, 20, 30, 77]);
    const out = fillBlockReference(block, new Uint8Array([0, 255]), {
      color: [255, 0, 0],
      opacity: 1,
      blendMode: 'normal',
    });
    expect(out).not.toBe(block.pixels);
    expect([...out.subarray(0, 4)]).toEqual([10, 20, 30, 77]);
    expect([...out.subarray(4)]).toEqual([255, 0, 0, 255]);
  });

  it('composites at 50 % onto transparent pixels as the colour at half alpha', () => {
    const out = fillBlockReference(rgbaBlock(1, 1, [0, 0, 0, 0]), null, {
      color: [40, 80, 120],
      opacity: 0.5,
      blendMode: 'multiply',
    });
    // ab = 0: the blend function has no backdrop to act on.
    expect([...out]).toEqual([40, 80, 120, 128]);
  });

  it('applies the blend function on an opaque backdrop', () => {
    const out = fillBlockReference(rgbaBlock(1, 1, [200, 100, 50, 255]), null, {
      color: [128, 255, 0],
      opacity: 1,
      blendMode: 'multiply',
    });
    expect([...out]).toEqual([Math.round((200 * 128) / 255), 100, 0, 255]);
  });

  it('matches the compositing formula on partial alpha and partial coverage', () => {
    const out = fillBlockReference(rgbaBlock(1, 1, [100, 150, 200, 128]), new Uint8Array([153]), {
      color: [250, 10, 90],
      opacity: 0.5,
      blendMode: 'screen',
    });
    const as = (0.5 * 153) / 255;
    const ab = 128 / 255;
    const ao = as + ab * (1 - as);
    const expected = [100, 150, 200].map((c, i) => {
      const cb = c / 255;
      const cs = [250, 10, 90][i]! / 255;
      const b = cb + cs - cb * cs;
      return Math.round((255 * (cs * as * (1 - ab) + cb * ab * (1 - as) + as * ab * b)) / ao);
    });
    expect([...out]).toEqual([...expected, Math.round(ao * 255)]);
  });

  it('writes the luminance grey into masks', () => {
    const block: FillBlock = { pixels: new Uint8Array([0, 255]), width: 2, height: 1, channels: 1 };
    const out = fillBlockReference(block, null, {
      color: [255, 0, 0],
      opacity: 1,
      blendMode: 'normal',
    });
    expect(fillGrey([255, 0, 0])).toBe(76);
    expect([...out]).toEqual([76, 76]);
    const half = fillBlockReference(block, null, {
      color: [255, 255, 255],
      opacity: 0.5,
      blendMode: 'normal',
    });
    expect([...half]).toEqual([128, 255]);
  });

  it('changes nothing at 0 % opacity', () => {
    const block = rgbaBlock(1, 1, [1, 2, 3, 4]);
    const out = fillBlockReference(block, null, {
      color: [9, 9, 9],
      opacity: 0,
      blendMode: 'normal',
    });
    expect([...out]).toEqual([1, 2, 3, 4]);
  });

  it('rejects blocks and coverage of the wrong size', () => {
    const fill = { color: [0, 0, 0] as const, opacity: 1, blendMode: 'normal' as const };
    expect(() =>
      fillBlockReference(
        { pixels: new Uint8Array(3), width: 1, height: 1, channels: 4 },
        null,
        fill,
      ),
    ).toThrow(RangeError);
    expect(() =>
      fillBlockReference(rgbaBlock(2, 1, [0, 0, 0, 0]), new Uint8Array(1), fill),
    ).toThrow(RangeError);
  });
});

describe('block helpers', () => {
  it('finds coverage bounds', () => {
    const mask = rectMask(8, 2, 3, 5, 7);
    expect(coverageBounds(mask, 8, 8)).toEqual({ x: 2, y: 3, width: 3, height: 4 });
    expect(coverageBounds(new Uint8Array(4), 2, 2)).toBeNull();
  });

  it('extracts and pastes a rect', () => {
    const buffer = Uint8Array.from({ length: 16 }, (_, i) => i);
    const rect = { x: 1, y: 1, width: 2, height: 2 };
    const block = extractBlock(buffer, 4, 1, rect);
    expect([...block]).toEqual([5, 6, 9, 10]);
    const pasted = pasteBlock(buffer, 4, 1, rect, new Uint8Array([0, 0, 0, 0]));
    expect(pasted).not.toBe(buffer);
    expect([...pasted]).toEqual([0, 1, 2, 3, 4, 0, 0, 7, 8, 0, 0, 11, 12, 13, 14, 15]);
  });
});

describe('strokeCoverage', () => {
  const size = 40;
  const mask = rectMask(size, 10, 12, 30, 28);

  it('Inside = selection minus contract(w)', () => {
    const inner = contract(mask, size, size, 3);
    const expected = mask.map((v, i) => (v === 255 && inner[i] === 0 ? 255 : v === 255 ? 0 : 0));
    expect([...strokeCoverage(mask, size, size, 3, 'inside')]).toEqual([...expected]);
  });

  it('Outside = expand(w) minus selection', () => {
    const outer = expand(mask, size, size, 4);
    const expected = outer.map((v, i) => (mask[i] === 255 ? 0 : v));
    expect([...strokeCoverage(mask, size, size, 4, 'outside')]).toEqual([...expected]);
  });

  it('Centre = border(w)', () => {
    expect([...strokeCoverage(mask, size, size, 5, 'center')]).toEqual([
      ...border(mask, size, size, 5),
    ]);
  });

  it('chains morphology steps above 100 px', () => {
    const big = 260;
    const square = rectMask(big, 5, 5, 255, 255);
    const cover = strokeCoverage(square, big, big, 120, 'inside');
    // A straight edge moves by exactly the width: row 130 is the first untouched one.
    expect(cover[130 * big + 124]).toBe(255);
    expect(cover[130 * big + 125]).toBe(0);
  });

  it('clamps the width to 1–250 whole px', () => {
    expect(clampStrokeWidth(0)).toBe(1);
    expect(clampStrokeWidth(300)).toBe(250);
    expect(clampStrokeWidth(2.6)).toBe(3);
    expect(clampStrokeWidth(Number.NaN)).toBe(1);
  });
});
