import { describe, expect, it } from 'vitest';
import { floodFill } from './floodFill';

type Rgba = readonly [number, number, number, number];

/** Builds an RGBA8 buffer from rows of palette keys (one character per pixel). */
function image(rows: string[], palette: Record<string, Rgba>): Uint8Array {
  const width = rows[0]!.length;
  const out = new Uint8Array(width * rows.length * 4);
  rows.forEach((row, y) => {
    for (let x = 0; x < width; x++) out.set(palette[row[x]!]!, (y * width + x) * 4);
  });
  return out;
}

/** Renders a mask as rows of '1'/'0' (non-zero = '1'). */
function binaryRows(mask: Uint8Array, width: number): string[] {
  const rows: string[] = [];
  for (let i = 0; i < mask.length; i += width) {
    rows.push(Array.from(mask.subarray(i, i + width), (v) => (v ? '1' : '0')).join(''));
  }
  return rows;
}

/** Deterministic pseudo-random generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Breadth-first 4-connected reference fill with the max-channel-difference rule. */
function referenceFill(
  rgba: Uint8Array,
  w: number,
  h: number,
  sx: number,
  sy: number,
  tol: number,
): Uint8Array {
  const out = new Uint8Array(w * h);
  const s = (sy * w + sx) * 4;
  const ok = (p: number): boolean =>
    [0, 1, 2, 3].every((c) => Math.abs(rgba[p * 4 + c]! - rgba[s + c]!) <= tol);
  const queue = [sy * w + sx];
  out[sy * w + sx] = 255;
  while (queue.length > 0) {
    const p = queue.shift()!;
    const x = p % w;
    const y = (p - x) / w;
    const next = [
      x > 0 ? p - 1 : -1,
      x < w - 1 ? p + 1 : -1,
      y > 0 ? p - w : -1,
      y < h - 1 ? p + w : -1,
    ];
    for (const q of next) {
      if (q >= 0 && out[q] === 0 && ok(q)) {
        out[q] = 255;
        queue.push(q);
      }
    }
  }
  return out;
}

const HARD = { antiAlias: false } as const;

describe('floodFill tolerance', () => {
  const seed: Rgba = [100, 100, 100, 255];
  // Each candidate differs from the seed by exactly 10 in one channel (R, G, B, A) or by 11.
  const palette: Record<string, Rgba> = {
    s: seed,
    r: [110, 100, 100, 255],
    g: [100, 90, 100, 255],
    b: [100, 100, 110, 255],
    a: [100, 100, 100, 245],
    x: [111, 100, 100, 255],
    y: [100, 100, 100, 244],
  };
  const rgba = image(['srgbaxy'], palette);

  it('includes a difference exactly at the tolerance and excludes one above it', () => {
    expect(
      binaryRows(floodFill(rgba, 7, 1, 0, 0, { ...HARD, tolerance: 10, contiguous: false }), 7),
    ).toEqual(['1111100']);
    expect(
      binaryRows(floodFill(rgba, 7, 1, 0, 0, { ...HARD, tolerance: 11, contiguous: false }), 7),
    ).toEqual(['1111111']);
    expect(
      binaryRows(floodFill(rgba, 7, 1, 0, 0, { ...HARD, tolerance: 9, contiguous: false }), 7),
    ).toEqual(['1000000']);
  });

  it('uses the largest channel difference, not the sum', () => {
    const px = image(['sm'], { s: seed, m: [110, 90, 110, 245] });
    expect(floodFill(px, 2, 1, 0, 0, { ...HARD, tolerance: 10 })[1]).toBe(255);
    expect(floodFill(px, 2, 1, 0, 0, { ...HARD, tolerance: 9 })[1]).toBe(0);
  });

  it('tolerance 0 selects only the exact seed colour and 255 selects everything', () => {
    expect(binaryRows(floodFill(rgba, 7, 1, 0, 0, { ...HARD, tolerance: 0 }), 7)).toEqual([
      '1000000',
    ]);
    const any = image(['kw'], { k: [0, 0, 0, 0], w: [255, 255, 255, 255] });
    expect(binaryRows(floodFill(any, 2, 1, 0, 0, { ...HARD, tolerance: 255 }), 2)).toEqual(['11']);
  });

  it('compares straight alpha, so transparent pixels of different colours differ', () => {
    const px = image(['tu'], { t: [0, 0, 0, 0], u: [255, 0, 0, 0] });
    expect(floodFill(px, 2, 1, 0, 0, { ...HARD, tolerance: 254 })[1]).toBe(0);
  });
});

describe('floodFill contiguous vs global', () => {
  const palette: Record<string, Rgba> = { r: [255, 0, 0, 255], b: [0, 0, 255, 255] };
  const rows = ['rrbrr', 'rrbrr', 'bbbbb', 'rbrbr'];
  const rgba = image(rows, palette);

  it('contiguous selects only the region around the seed', () => {
    expect(binaryRows(floodFill(rgba, 5, 4, 0, 0, { ...HARD, tolerance: 0 }), 5)).toEqual([
      '11000',
      '11000',
      '00000',
      '00000',
    ]);
  });

  it('global selects every matching pixel', () => {
    expect(
      binaryRows(floodFill(rgba, 5, 4, 0, 0, { ...HARD, tolerance: 0, contiguous: false }), 5),
    ).toEqual(['11011', '11011', '00000', '10101']);
  });

  it('is 4-connected: diagonal neighbours are not joined', () => {
    const diag = image(['rb', 'br'], palette);
    expect(binaryRows(floodFill(diag, 2, 2, 0, 0, { ...HARD, tolerance: 0 }), 2)).toEqual([
      '10',
      '00',
    ]);
  });

  it('fills concave and spiral regions completely', () => {
    const spiral = image(
      ['rrrrrrr', 'bbbbbbr', 'rrrrrbr', 'rbbbrbr', 'rbrrrbr', 'rbbbbbr', 'rrrrrrr'],
      palette,
    );
    const mask = floodFill(spiral, 7, 7, 3, 4, { ...HARD, tolerance: 0 });
    expect(binaryRows(mask, 7)).toEqual([
      '1111111',
      '0000001',
      '1111101',
      '1000101',
      '1011101',
      '1000001',
      '1111111',
    ]);
  });

  it('matches a breadth-first reference fill on random images', () => {
    const next = rng(42);
    for (let trial = 0; trial < 20; trial++) {
      const w = 5 + Math.floor(next() * 40);
      const h = 5 + Math.floor(next() * 40);
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < rgba.length; i++) rgba[i] = Math.floor(next() * 4) * 20;
      const sx = Math.floor(next() * w);
      const sy = Math.floor(next() * h);
      const tol = Math.floor(next() * 50);
      const mask = floodFill(rgba, w, h, sx, sy, { ...HARD, tolerance: tol });
      expect(mask).toEqual(referenceFill(rgba, w, h, sx, sy, tol));
    }
  });
});

describe('floodFill seed and inputs', () => {
  const rgba = image(['ab', 'ab'], { a: [1, 2, 3, 255], b: [200, 2, 3, 255] });

  it('returns an empty mask for a seed outside the buffer', () => {
    for (const [x, y] of [
      [-1, 0],
      [0, -0.5],
      [2, 0],
      [0, 2],
      [Number.NaN, 0],
    ] as const) {
      const mask = floodFill(rgba, 2, 2, x, y, HARD);
      expect(mask).toHaveLength(4);
      expect(Array.from(mask)).toEqual([0, 0, 0, 0]);
    }
  });

  it('floors fractional seed coordinates', () => {
    expect(binaryRows(floodFill(rgba, 2, 2, 1.9, 0.2, { ...HARD, tolerance: 0 }), 2)).toEqual([
      '01',
      '01',
    ]);
  });

  it('never mutates the input buffer', () => {
    const copy = rgba.slice();
    floodFill(rgba, 2, 2, 0, 0, { tolerance: 0 });
    floodFill(rgba, 2, 2, 0, 0, { tolerance: 0, contiguous: false });
    expect(rgba).toEqual(copy);
  });

  it('accepts Uint8ClampedArray input', () => {
    const clamped = new Uint8ClampedArray(rgba);
    expect(floodFill(clamped, 2, 2, 0, 0, { ...HARD, tolerance: 0 })).toEqual(
      floodFill(rgba, 2, 2, 0, 0, { ...HARD, tolerance: 0 }),
    );
  });

  it('rejects a buffer that is too small', () => {
    expect(() => floodFill(new Uint8Array(12), 2, 2, 0, 0)).toThrow(RangeError);
  });
});

describe('floodFill anti-alias', () => {
  const palette: Record<string, Rgba> = { w: [255, 255, 255, 255], k: [0, 0, 0, 255] };

  it('softens a straight edge with a 1-px blur and keeps the interior solid', () => {
    const rgba = image(['wwwkkk', 'wwwkkk', 'wwwkkk'], palette);
    const mask = floodFill(rgba, 6, 3, 0, 0, { tolerance: 0, antiAlias: true });
    for (let y = 0; y < 3; y++) {
      expect(Array.from(mask.subarray(y * 6, y * 6 + 6))).toEqual([255, 255, 170, 85, 0, 0]);
    }
  });

  it('preserves total coverage along straight edges', () => {
    const rgba = image(['wwwkkk', 'wwwkkk', 'wwwkkk'], palette);
    const hard = floodFill(rgba, 6, 3, 0, 0, { tolerance: 0, antiAlias: false });
    const soft = floodFill(rgba, 6, 3, 0, 0, { tolerance: 0, antiAlias: true });
    const sum = (m: Uint8Array): number => m.reduce((s, v) => s + v, 0);
    expect(sum(soft)).toBe(sum(hard));
  });

  it('is on by default', () => {
    const rgba = image(['wk'], palette);
    expect(Array.from(floodFill(rgba, 2, 1, 0, 0, { tolerance: 0 }))).toEqual([170, 85]);
  });
});

describe('floodFill performance', () => {
  it('fills a 4K buffer in under 500 ms', () => {
    const w = 3840;
    const h = 2160;
    const rgba = new Uint8Array(w * h * 4).fill(128);
    // A frame of a different colour around the edge and a diagonal barrier with gaps.
    for (let x = 0; x < w; x++) {
      rgba.set([0, 0, 0, 255], x * 4);
      rgba.set([0, 0, 0, 255], ((h - 1) * w + x) * 4);
    }
    for (let y = 0; y < h; y += 2) rgba.set([0, 0, 0, 255], (y * w + (y % w)) * 4);
    const start = performance.now();
    const mask = floodFill(rgba, w, h, w / 2, h / 2, { tolerance: 10, antiAlias: true });
    const elapsed = performance.now() - start;
    expect(mask[(h / 2) * w + w / 2]).toBe(255);
    expect(mask[1]).toBe(85);
    expect(elapsed).toBeLessThan(500);
  });
});
