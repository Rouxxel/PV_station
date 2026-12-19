import { describe, expect, it } from 'vitest';
import { border, contract, expand, smooth } from './morphology';

/** Parses rows of '1'/'0' (or '#'/'.') into a 0/255 mask. */
function mask(rows: string[]): Uint8Array {
  const w = rows[0]!.length;
  const out = new Uint8Array(w * rows.length);
  rows.forEach((row, y) => {
    for (let x = 0; x < w; x++) out[y * w + x] = row[x] === '1' || row[x] === '#' ? 255 : 0;
  });
  return out;
}

/** Renders the mask thresholded at 128 as rows of '1'/'0'. */
function rows(m: Uint8Array, width: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < m.length; i += width) {
    out.push(Array.from(m.subarray(i, i + width), (v) => (v >= 128 ? '1' : '0')).join(''));
  }
  return out;
}

function threshold(m: Uint8Array): Uint8Array {
  return m.map((v) => (v >= 128 ? 1 : 0));
}

/** A w×h mask with a filled rectangle. */
function rect(w: number, h: number, x: number, y: number, rw: number, rh: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let j = y; j < y + rh; j++) out.fill(255, j * w + x, j * w + x + rw);
  return out;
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

/** Random blobby mask with some partial coverage values. */
function randomMask(next: () => number, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const blobs = 1 + Math.floor(next() * 4);
  for (let b = 0; b < blobs; b++) {
    const cx = next() * w;
    const cy = next() * h;
    const rad = 1 + next() * Math.min(w, h) * 0.4;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= rad * rad) out[y * w + x] = 255;
      }
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (next() < 0.05) out[i] = Math.floor(next() * 256);
  }
  return out;
}

/** Brute-force squared distance from (x, y) to the nearest pixel where `pred` holds. */
function bruteDist2(
  m: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  pred: (v: number) => boolean,
): number {
  let best = Infinity;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (pred(m[j * w + i]!)) best = Math.min(best, (i - x) ** 2 + (j - y) ** 2);
    }
  }
  return best;
}

const inside = (v: number): boolean => v >= 128;
const outside = (v: number): boolean => v < 128;

/** Brute-force circular dilation of the thresholded shape (binary 0/1). */
function refExpand(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) out[y * w + x] = bruteDist2(m, w, h, x, y, inside) <= r * r ? 1 : 0;
  }
  return out;
}

/** Brute-force circular erosion; pixels beyond the canvas do not count as outside. */
function refContract(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const keep = inside(m[y * w + x]!) && bruteDist2(m, w, h, x, y, outside) > r * r;
      out[y * w + x] = keep ? 1 : 0;
    }
  }
  return out;
}

/** Brute-force majority filter over a (2r+1)² window with clamped edges. */
function refSmooth(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const area = (2 * r + 1) ** 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let j = y - r; j <= y + r; j++) {
        for (let i = x - r; i <= x + r; i++) {
          const cx = Math.min(w - 1, Math.max(0, i));
          const cy = Math.min(h - 1, Math.max(0, j));
          if (inside(m[cy * w + cx]!)) n++;
        }
      }
      out[y * w + x] = 2 * n > area ? 1 : 0;
    }
  }
  return out;
}

describe('expand', () => {
  it('grows a single pixel into the circular structuring element', () => {
    const m = new Uint8Array(49);
    m[24] = 255;
    expect(rows(expand(m, 7, 7, 2), 7)).toEqual([
      '0000000',
      '0001000',
      '0011100',
      '0111110',
      '0011100',
      '0001000',
      '0000000',
    ]);
  });

  it('grows a square with exact r offsets on the edges and rounded corners', () => {
    const m = rect(12, 12, 4, 4, 4, 4);
    expect(rows(expand(m, 12, 12, 3), 12)).toEqual([
      '000000000000',
      '000011110000',
      '001111111100',
      '001111111100',
      '011111111110',
      '011111111110',
      '011111111110',
      '011111111110',
      '001111111100',
      '001111111100',
      '000011110000',
      '000000000000',
    ]);
  });

  it('moves straight edges by exactly r px', () => {
    const w = 40;
    const m = rect(w, w, 15, 15, 10, 10);
    const out = expand(m, w, w, 5);
    const mid = 20 * w;
    expect(rows(out.subarray(mid, mid + w), w)[0]).toBe(
      '0'.repeat(10) + '1'.repeat(20) + '0'.repeat(10),
    );
    // Crisp straight edges: no rim coverage next to them.
    expect(out[mid + 9]).toBe(0);
    expect(out[mid + 10]).toBe(255);
  });

  it('anti-aliases the rim with coverage r + 0.5 − d, always below 128', () => {
    const m = new Uint8Array(25);
    m[12] = 255;
    const out = expand(m, 5, 5, 1);
    // Diagonal neighbours: d = √2, coverage 1.5 − √2.
    expect(out[6]).toBe(Math.round((1.5 - Math.SQRT2) * 255));
    expect(out[7]).toBe(255);
    expect(out[0]).toBe(0);
  });

  it('matches a brute-force circular dilation on random masks', () => {
    const next = rng(7);
    for (let trial = 0; trial < 12; trial++) {
      const w = 8 + Math.floor(next() * 25);
      const h = 8 + Math.floor(next() * 25);
      const m = randomMask(next, w, h);
      const r = 1 + Math.floor(next() * 6);
      const out = expand(m, w, h, r);
      expect(threshold(out)).toEqual(refExpand(m, w, h, r));
      for (let i = 0; i < out.length; i++) {
        if (out[i] !== 255 && out[i] !== 0) {
          const d = Math.sqrt(bruteDist2(m, w, h, i % w, Math.floor(i / w), inside));
          expect(out[i]).toBe(Math.round((r + 0.5 - d) * 255));
        }
      }
    }
  });

  it('thresholds partial coverage at 128', () => {
    const m = new Uint8Array([0, 0, 127, 0, 0, 0, 0, 128, 0, 0]);
    expect(rows(expand(m, 10, 1, 1), 10)).toEqual(['0000001110']);
  });

  it('returns an empty mask for an empty input and a copy for radius 0', () => {
    expect(Array.from(expand(new Uint8Array(9), 3, 3, 4))).toEqual(new Array(9).fill(0));
    const m = new Uint8Array([0, 100, 255, 7]);
    const copy = expand(m, 2, 2, 0);
    expect(copy).toEqual(m);
    expect(copy).not.toBe(m);
  });
});

describe('contract', () => {
  it('shrinks a square by exactly r px on the edges', () => {
    const m = rect(12, 12, 1, 1, 10, 10);
    expect(rows(contract(m, 12, 12, 3), 12)).toEqual([
      '000000000000',
      '000000000000',
      '000000000000',
      '000000000000',
      '000011110000',
      '000011110000',
      '000011110000',
      '000011110000',
      '000000000000',
      '000000000000',
      '000000000000',
      '000000000000',
    ]);
  });

  it('erodes concave corners with the circular structuring element', () => {
    const m = mask(['#######', '#######', '#######', '###....', '###....', '###....', '###....']);
    // The outside quadrant's corner (3, 3) removes a disc of radius 2 around it.
    expect(rows(contract(m, 7, 7, 2), 7)).toEqual(
      rows(
        refContract(m, 7, 7, 2).map((v) => v * 255),
        7,
      ),
    );
  });

  it('does not eat in from the canvas bounds', () => {
    const full = new Uint8Array(30).fill(255);
    expect(Array.from(contract(full, 6, 5, 3))).toEqual(new Array(30).fill(255));
    const left = rect(8, 4, 0, 0, 4, 4);
    expect(rows(contract(left, 8, 4, 1), 8)).toEqual([
      '11100000',
      '11100000',
      '11100000',
      '11100000',
    ]);
  });

  it('matches a brute-force circular erosion on random masks', () => {
    const next = rng(11);
    for (let trial = 0; trial < 12; trial++) {
      const w = 8 + Math.floor(next() * 25);
      const h = 8 + Math.floor(next() * 25);
      const m = randomMask(next, w, h);
      const r = 1 + Math.floor(next() * 6);
      const out = contract(m, w, h, r);
      expect(threshold(out)).toEqual(refContract(m, w, h, r));
    }
  });

  it('is the complement of expanding the complement (away from the canvas bounds)', () => {
    const next = rng(5);
    const w = 30;
    const h = 30;
    const m = randomMask(next, w, h);
    // Keep a 6 px empty frame so canvas-bound handling plays no part.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x < 6 || y < 6 || x >= w - 6 || y >= h - 6) m[y * w + x] = 0;
      }
    }
    const inv = m.map((v) => 255 - v);
    const viaExpand = expand(inv, w, h, 3).map((v) => 255 - v);
    // 255 − v flips the threshold at 128 (127.5), so compare the binary shapes.
    expect(threshold(contract(m, w, h, 3))).toEqual(
      threshold(viaExpand).map((v, i) => (m[i]! >= 128 ? v : 0)),
    );
  });

  it('gives kept pixels coverage ≥ 128 and removes the rest', () => {
    const m = rect(20, 20, 2, 2, 16, 16);
    const out = contract(m, 20, 20, 4);
    for (const v of out) expect(v === 0 || v >= 128).toBe(true);
  });
});

describe('smooth', () => {
  it('removes specks and fills pinholes', () => {
    const m = mask([
      '.........',
      '.#.......',
      '.........',
      '...#####.',
      '...##.##.',
      '...#####.',
      '.........',
    ]);
    expect(rows(smooth(m, 9, 7, 1), 9)).toEqual([
      '000000000',
      '000000000',
      '000000000',
      '000011100',
      '000111110',
      '000011100',
      '000000000',
    ]);
  });

  it('rounds the corners of a square and keeps its interior', () => {
    const m = rect(10, 10, 2, 2, 6, 6);
    expect(rows(smooth(m, 10, 10, 1), 10)).toEqual([
      '0000000000',
      '0000000000',
      '0001111000',
      '0011111100',
      '0011111100',
      '0011111100',
      '0011111100',
      '0001111000',
      '0000000000',
      '0000000000',
    ]);
  });

  it('keeps a full selection full (canvas edges repeat)', () => {
    expect(Array.from(smooth(new Uint8Array(20).fill(255), 5, 4, 3))).toEqual(
      new Array(20).fill(255),
    );
  });

  it('matches a brute-force majority filter on random masks', () => {
    const next = rng(23);
    for (let trial = 0; trial < 12; trial++) {
      const w = 6 + Math.floor(next() * 25);
      const h = 6 + Math.floor(next() * 25);
      const m = randomMask(next, w, h);
      for (let i = 0; i < m.length; i++) if (next() < 0.1) m[i] = 255 - m[i]!;
      const r = 1 + Math.floor(next() * 4);
      expect(threshold(smooth(m, w, h, r))).toEqual(refSmooth(m, w, h, r));
    }
  });
});

describe('border', () => {
  it('equals expand XOR contract on the thresholded shapes', () => {
    const next = rng(99);
    for (let trial = 0; trial < 10; trial++) {
      const w = 10 + Math.floor(next() * 25);
      const h = 10 + Math.floor(next() * 25);
      const m = randomMask(next, w, h);
      const bw = 1 + Math.floor(next() * 9);
      const e = threshold(expand(m, w, h, Math.ceil(bw / 2)));
      const c = threshold(contract(m, w, h, Math.floor(bw / 2)));
      expect(threshold(border(m, w, h, bw))).toEqual(e.map((v, i) => v ^ c[i]!));
    }
  });

  it('is a band of the given width straddling the edge of a square', () => {
    const m = rect(14, 14, 3, 3, 8, 8);
    expect(rows(border(m, 14, 14, 4), 14)).toEqual([
      '00000000000000',
      '00011111111000',
      '00111111111100',
      '01111111111110',
      '01111111111110',
      '01111000011110',
      '01111000011110',
      '01111000011110',
      '01111000011110',
      '01111111111110',
      '01111111111110',
      '00111111111100',
      '00011111111000',
      '00000000000000',
    ]);
  });

  it('selects nothing for width 0', () => {
    expect(Array.from(border(rect(4, 4, 1, 1, 2, 2), 4, 4, 0))).toEqual(new Array(16).fill(0));
  });
});

describe('morphology inputs', () => {
  it('never mutates the input mask', () => {
    const next = rng(3);
    const m = randomMask(next, 20, 20);
    const copy = m.slice();
    for (const op of [expand, contract, smooth, border]) {
      const out = op(m, 20, 20, 3);
      expect(out).not.toBe(m);
    }
    expect(m).toEqual(copy);
  });

  it('rejects a mask of the wrong size', () => {
    expect(() => expand(new Uint8Array(5), 2, 2, 1)).toThrow(RangeError);
  });

  it('clamps and rounds the radius', () => {
    const m = rect(9, 9, 4, 4, 1, 1);
    expect(expand(m, 9, 9, 1.4)).toEqual(expand(m, 9, 9, 1));
    expect(expand(m, 9, 9, -3)).toEqual(m);
    expect(expand(m, 9, 9, Number.NaN)).toEqual(m);
  });

  it('expands a 4K mask quickly', () => {
    const w = 3840;
    const h = 2160;
    const m = rect(w, h, 500, 500, 2000, 1000);
    const start = performance.now();
    const out = expand(m, w, h, 50);
    const elapsed = performance.now() - start;
    expect(out[450 * w + 1500]).toBe(255);
    expect(out[449 * w + 1500]).toBe(0);
    expect(elapsed).toBeLessThan(3000);
  });
});
