import { describe, expect, it } from 'vitest';
import { rasterizeEllipse, rasterizePolygon, rasterizeRect } from './rasterize';

/** Renders a mask as rows of '1'/'0' (non-zero = '1') for readable binary comparisons. */
function binaryRows(mask: Uint8Array, width: number): string[] {
  const rows: string[] = [];
  for (let i = 0; i < mask.length; i += width) {
    rows.push(Array.from(mask.subarray(i, i + width), (v) => (v ? '1' : '0')).join(''));
  }
  return rows;
}

function sum(mask: Uint8Array): number {
  let total = 0;
  for (const v of mask) total += v;
  return total;
}

/** Collects every pixel differing from `expected` by more than `tolerance`. */
function diffs(actual: Uint8Array, expected: ArrayLike<number>, tolerance: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < expected.length; i++) {
    if (Math.abs(actual[i]! - expected[i]!) > tolerance) {
      out.push(`#${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
  return out;
}

describe('rasterizeRect', () => {
  // x ∈ [2.3, 5.7): column coverage 0.7, 1, 1, 0.7; y ∈ [1.6, 3.8): row coverage 0.4, 1, 0.8.
  const rect = { x: 2.3, y: 1.6, width: 3.4, height: 2.2 };

  it('anti-aliases fractional edges to the covered fraction × 255 (±1)', () => {
    const mask = rasterizeRect(8, 5, rect, { antiAlias: true });
    // prettier-ignore
    const expected = [
      0, 0,   0,   0,   0,   0, 0, 0,
      0, 0,  71, 102, 102,  71, 0, 0, // 0.28, 0.4
      0, 0, 179, 255, 255, 179, 0, 0, // 0.7, 1
      0, 0, 143, 204, 204, 143, 0, 0, // 0.56, 0.8
      0, 0,   0,   0,   0,   0, 0, 0,
    ];
    expect(diffs(mask, expected, 1)).toEqual([]);
  });

  it('selects pixels whose centre is inside without anti-aliasing', () => {
    const mask = rasterizeRect(8, 5, rect, { antiAlias: false });
    expect(binaryRows(mask, 8)).toEqual([
      '00000000',
      '00000000',
      '00111100',
      '00111100',
      '00000000',
    ]);
    expect(new Set(mask)).toEqual(new Set([0, 255]));
  });

  it('treats edges as half-open at pixel centres', () => {
    // Centres 1.5 and 2.5 are inside [1.5, 3.5); 3.5 is not.
    const mask = rasterizeRect(5, 1, { x: 1.5, y: 0, width: 2, height: 1 }, { antiAlias: false });
    expect(binaryRows(mask, 5)).toEqual(['01100']);
  });

  it('normalises negative sizes and clips to the canvas', () => {
    const a = rasterizeRect(6, 4, { x: 8, y: 5, width: -6, height: -7 }, { antiAlias: true });
    const b = rasterizeRect(6, 4, { x: 2, y: -2, width: 6, height: 7 }, { antiAlias: true });
    expect(a).toEqual(b);
    expect(binaryRows(a, 6)).toEqual(['001111', '001111', '001111', '001111']);
  });

  it('returns an empty mask for zero-size or off-canvas rects', () => {
    expect(sum(rasterizeRect(4, 4, { x: 1, y: 1, width: 0, height: 2 }, { antiAlias: true }))).toBe(
      0,
    );
    expect(
      sum(rasterizeRect(4, 4, { x: -5, y: 1, width: 3, height: 2 }, { antiAlias: false })),
    ).toBe(0);
  });
});

describe('rasterizeEllipse', () => {
  it('matches a hand-computed non-AA mask (pixel-centre test)', () => {
    // Centre (3, 2), radii 3 × 2. Row 0 (y = 0.5): half-width 3·√(1 − 0.75²) ≈ 1.98 → x ∈
    // [1.02, 4.98], centres 1.5..4.5. Row 1 (y = 1.5): half-width ≈ 2.90 → all six centres.
    const mask = rasterizeEllipse(6, 4, { x: 0, y: 0, width: 6, height: 4 }, { antiAlias: false });
    expect(binaryRows(mask, 6)).toEqual(['011110', '111111', '111111', '011110']);
  });

  it('agrees with a brute-force centre test at fractional coordinates', () => {
    const rect = { x: 3.3, y: 2.7, width: 21.4, height: 13.9 };
    const mask = rasterizeEllipse(30, 20, rect, { antiAlias: false });
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const expected = new Uint8Array(30 * 20);
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 30; x++) {
        const dx = (x + 0.5 - cx) / (rect.width / 2);
        const dy = (y + 0.5 - cy) / (rect.height / 2);
        expected[y * 30 + x] = dx * dx + dy * dy <= 1 ? 255 : 0;
      }
    }
    expect(diffs(mask, expected, 0)).toEqual([]);
  });

  it('is symmetric and its anti-aliased area is πab within 1 %', () => {
    const w = 100;
    const h = 60;
    const a = 40;
    const b = 25;
    const mask = rasterizeEllipse(
      w,
      h,
      { x: 50 - a, y: 30 - b, width: 2 * a, height: 2 * b },
      { antiAlias: true },
    );
    const asymmetric: string[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = mask[y * w + x];
        if (v !== mask[y * w + (w - 1 - x)] || v !== mask[(h - 1 - y) * w + x]) {
          asymmetric.push(`${x},${y}`);
        }
      }
    }
    expect(asymmetric).toEqual([]);
    const area = sum(mask) / 255;
    expect(Math.abs(area - Math.PI * a * b) / (Math.PI * a * b)).toBeLessThan(0.01);
    expect(mask[30 * w + 50]).toBe(255);
    expect(mask[0]).toBe(0);
    // Edge pixels carry partial coverage in 1/16 steps.
    expect(Array.from(mask).some((v) => v > 0 && v < 255)).toBe(true);
  });

  it('clips to the canvas', () => {
    const clipped = rasterizeEllipse(
      10,
      10,
      { x: -10, y: -10, width: 20, height: 20 },
      {
        antiAlias: true,
      },
    );
    const full = rasterizeEllipse(
      20,
      20,
      { x: 0, y: 0, width: 20, height: 20 },
      {
        antiAlias: true,
      },
    );
    const expected = new Uint8Array(100);
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) expected[y * 10 + x] = full[(y + 10) * 20 + (x + 10)]!;
    }
    expect(clipped).toEqual(expected);
  });
});

describe('rasterizePolygon', () => {
  /** Pentagram drawn by connecting every second vertex of a regular pentagon. */
  function pentagram(cx: number, cy: number, r: number): { x: number; y: number }[] {
    const points: { x: number; y: number }[] = [];
    for (let i = 0; i < 5; i++) {
      const angle = -Math.PI / 2 + (i * 2 * (2 * Math.PI)) / 5;
      points.push({ x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
    }
    return points;
  }

  it('fills the centre of a self-intersecting pentagram under non-zero, not under even-odd', () => {
    const star = pentagram(50, 50, 40);
    const nonzero = rasterizePolygon(100, 100, star, { antiAlias: true, fillRule: 'nonzero' });
    const evenodd = rasterizePolygon(100, 100, star, { antiAlias: true, fillRule: 'evenodd' });
    const defaultRule = rasterizePolygon(100, 100, star, { antiAlias: true });
    expect(defaultRule).toEqual(nonzero);
    expect(nonzero[50 * 100 + 50]).toBe(255);
    expect(evenodd[50 * 100 + 50]).toBe(0);
    // A point inside one tip (towards the top vertex) is filled under both rules.
    expect(nonzero[20 * 100 + 50]).toBe(255);
    expect(evenodd[20 * 100 + 50]).toBe(255);
    expect(nonzero[2 * 100 + 2]).toBe(0);
  });

  it('matches the rectangle rasterizer for an axis-aligned square', () => {
    const square = [
      { x: 1.5, y: 1 },
      { x: 4.5, y: 1 },
      { x: 4.5, y: 3 },
      { x: 1.5, y: 3 },
    ];
    const rectOpts = { x: 1.5, y: 1, width: 3, height: 2 };
    expect(rasterizePolygon(6, 4, square, { antiAlias: false })).toEqual(
      rasterizeRect(6, 4, rectOpts, { antiAlias: false }),
    );
    // Quarter-pixel edges are exact under 4×4 supersampling, so AA matches the exact area too.
    const quarter = [
      { x: 1.25, y: 0.75 },
      { x: 4.5, y: 0.75 },
      { x: 4.5, y: 3.25 },
      { x: 1.25, y: 3.25 },
    ];
    expect(rasterizePolygon(6, 4, quarter, { antiAlias: true })).toEqual(
      rasterizeRect(6, 4, { x: 1.25, y: 0.75, width: 3.25, height: 2.5 }, { antiAlias: true }),
    );
  });

  it('fills a triangle with the expected area and winding-independent result', () => {
    const tri = [
      { x: 2, y: 2 },
      { x: 42, y: 2 },
      { x: 2, y: 32 },
    ];
    const cw = rasterizePolygon(50, 40, tri, { antiAlias: true });
    const ccw = rasterizePolygon(50, 40, [...tri].reverse(), { antiAlias: true });
    expect(cw).toEqual(ccw);
    expect(Math.abs(sum(cw) / 255 - 600) / 600).toBeLessThan(0.01);
  });

  it('clips to the canvas and ignores degenerate input', () => {
    const big = [
      { x: -10, y: -10 },
      { x: 20, y: -10 },
      { x: 20, y: 20 },
      { x: -10, y: 20 },
    ];
    expect(sum(rasterizePolygon(4, 3, big, { antiAlias: true }))).toBe(12 * 255);
    expect(sum(rasterizePolygon(4, 3, big.slice(0, 2), { antiAlias: true }))).toBe(0);
    const flat = [
      { x: 0, y: 1 },
      { x: 3, y: 1 },
      { x: 2, y: 1 },
    ];
    expect(sum(rasterizePolygon(4, 3, flat, { antiAlias: true }))).toBe(0);
  });
});

describe('rasterization performance', () => {
  it('rasterizes a 4K rect and ellipse in under 200 ms each', () => {
    const w = 3840;
    const h = 2160;
    // Warm up the JIT on a small canvas.
    rasterizeRect(64, 64, { x: 1.5, y: 1.5, width: 60, height: 60 }, { antiAlias: true });
    rasterizeEllipse(64, 64, { x: 1.5, y: 1.5, width: 60, height: 60 }, { antiAlias: true });

    const rectStart = performance.now();
    rasterizeRect(w, h, { x: 10.5, y: 10.5, width: w - 21, height: h - 21 }, { antiAlias: true });
    const rectMs = performance.now() - rectStart;

    const ellipseStart = performance.now();
    rasterizeEllipse(w, h, { x: 0.5, y: 0.5, width: w - 1, height: h - 1 }, { antiAlias: true });
    const ellipseMs = performance.now() - ellipseStart;

    expect(rectMs).toBeLessThan(200);
    expect(ellipseMs).toBeLessThan(200);
  });
});
