import { describe, expect, it } from 'vitest';

import {
  dabCoverage,
  defaultBrushParams,
  dirtyRect,
  innerRadius,
  referenceStroke,
  referenceStrokeMask,
  StrokeState,
  strokeDabs,
  type BrushParams,
  type Dab,
  type StrokePoint,
} from './dabs';

function params(overrides: Partial<BrushParams> = {}): BrushParams {
  return { ...defaultBrushParams(), ...overrides };
}

/** `count` events on a quarter circle of radius 120 around (150, 150). */
function arc(count: number): StrokePoint[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / (count - 1)) * (Math.PI / 2);
    return { x: 150 + 120 * Math.cos(angle), y: 150 + 120 * Math.sin(angle), pressure: 1 };
  });
}

/** The same polyline described by `perSegment` events per segment. */
function subdivide(points: readonly StrokePoint[], perSegment: number): StrokePoint[] {
  const out: StrokePoint[] = [points[0] as StrokePoint];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as StrokePoint;
    const b = points[i] as StrokePoint;
    for (let k = 1; k <= perSegment; k++) {
      const t = k / perSegment;
      out.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        pressure: a.pressure + (b.pressure - a.pressure) * t,
      });
    }
  }
  return out;
}

function gaps(dabs: readonly Dab[]): number[] {
  return dabs.slice(1).map((dab, i) => {
    const prev = dabs[i] as Dab;
    return Math.hypot(dab.x - prev.x, dab.y - prev.y);
  });
}

describe('StrokeState spacing', () => {
  it('places the first dab on the first point', () => {
    const state = new StrokeState(params({ size: 20 }));
    expect(state.addPoint({ x: 3.25, y: 7.5, pressure: 1 })).toEqual([
      { x: 3.25, y: 7.5, size: 20, flowAlpha: 1 },
    ]);
  });

  it('spaces dabs by spacing x diameter on a straight line', () => {
    const dabs = strokeDabs(
      [
        { x: 0, y: 0, pressure: 1 },
        { x: 100, y: 0, pressure: 1 },
      ],
      params({ size: 50 }),
    );
    expect(dabs.map((d) => Math.round(d.x * 1e9) / 1e9)).toEqual(
      Array.from({ length: 21 }, (_, i) => i * 5),
    );
  });

  it('gives the same evenly spaced dabs for 10 or 200 events along a curve', () => {
    const p = params({ size: 40 }); // 4 px spacing
    const coarse = arc(10);
    const fine = subdivide(coarse, 22); // 9 segments x 22 + 1 = 199 events
    fine.push(coarse[coarse.length - 1] as StrokePoint); // 200 events, last one repeats
    expect(fine).toHaveLength(200);

    const a = strokeDabs(coarse, p);
    const b = strokeDabs(fine, p);
    expect(a.length).toBeGreaterThan(40);
    expect(b).toHaveLength(a.length);
    const positionErrors = a.filter((dab, i) => {
      const other = b[i] as Dab;
      return Math.hypot(dab.x - other.x, dab.y - other.y) > 0.5;
    });
    expect(positionErrors).toEqual([]);
    const badGaps = [...gaps(a), ...gaps(b)].filter((gap) => Math.abs(gap - 4) > 0.5);
    expect(badGaps).toEqual([]);
  });

  it('carries the remainder between short segments', () => {
    // 1 px events with a 3 px spacing: dabs every third event, not one per event.
    const points = Array.from({ length: 31 }, (_, i) => ({ x: i, y: 0, pressure: 1 }));
    const dabs = strokeDabs(points, params({ size: 30 }));
    expect(dabs.map((d) => Math.round(d.x * 1e6) / 1e6)).toEqual(
      Array.from({ length: 11 }, (_, i) => i * 3),
    );
  });

  it('emits nothing for repeated points', () => {
    const state = new StrokeState(params());
    state.addPoint({ x: 5, y: 5, pressure: 1 });
    expect(state.addPoint({ x: 5, y: 5, pressure: 1 })).toEqual([]);
  });

  it('keeps a minimum distance for 1 px brushes', () => {
    const dabs = strokeDabs(
      [
        { x: 0, y: 0, pressure: 1 },
        { x: 10, y: 0, pressure: 1 },
      ],
      params({ size: 1 }),
    );
    expect(dabs).toHaveLength(21);
  });
});

describe('pressure', () => {
  const line = (p0: number, p1: number): StrokePoint[] => [
    { x: 0, y: 0, pressure: p0 },
    { x: 100, y: 0, pressure: p1 },
  ];

  it('scales size when pressureSize is on, never below 1 px', () => {
    const dabs = strokeDabs(line(0.5, 0.5), params({ size: 40, pressureSize: true }));
    expect(dabs.every((d) => d.size === 20 && d.flowAlpha === 1)).toBe(true);
    // Spacing follows the pressure-scaled diameter: 2 px.
    expect(dabs).toHaveLength(51);
    const tiny = strokeDabs(line(0, 0), params({ size: 40, pressureSize: true }));
    expect(tiny.every((d) => d.size === 1)).toBe(true);
  });

  it('scales flow when pressureOpacity is on', () => {
    const dabs = strokeDabs(line(0.25, 0.25), params({ flow: 0.8, pressureOpacity: true }));
    expect(dabs.every((d) => Math.abs(d.flowAlpha - 0.2) < 1e-12 && d.size === 30)).toBe(true);
  });

  it('ignores pressure when both toggles are off', () => {
    const dabs = strokeDabs(line(0.1, 0.9), params({ size: 40, flow: 0.5 }));
    expect(dabs.every((d) => d.size === 40 && d.flowAlpha === 0.5)).toBe(true);
  });

  it('interpolates pressure along a segment', () => {
    const dabs = strokeDabs(line(0, 1), params({ size: 100, pressureSize: true, spacing: 0.5 }));
    // Each dab's size is 100 x the pressure at its position x / 100 (1 px minimum near x = 0).
    expect(dabs.length).toBeGreaterThan(5);
    expect(dabs.every((d) => Math.abs(d.size - Math.max(1, d.x)) < 1e-9)).toBe(true);
  });
});

describe('dirtyRect', () => {
  it('is null without dabs', () => {
    expect(dirtyRect([])).toBeNull();
  });

  it('covers every dab with integer bounds', () => {
    expect(dirtyRect([{ x: 10.5, y: 20.25, size: 5, flowAlpha: 1 }])).toEqual({
      x: 8,
      y: 17,
      width: 5,
      height: 6,
    });
    expect(
      dirtyRect([
        { x: 10, y: 10, size: 4, flowAlpha: 1 },
        { x: 30.2, y: -3.7, size: 2, flowAlpha: 1 },
      ]),
    ).toEqual({ x: 8, y: -5, width: 24, height: 17 });
  });

  it('contains every pixel with non-zero coverage', () => {
    const dabs: Dab[] = [
      { x: 12.3, y: 9.8, size: 7.4, flowAlpha: 1 },
      { x: 20.5, y: 14.5, size: 3, flowAlpha: 1 },
    ];
    const rect = dirtyRect(dabs);
    expect(rect).not.toBeNull();
    const outside: string[] = [];
    for (let y = 0; y < 30; y++) {
      for (let x = 0; x < 30; x++) {
        const covered = dabs.some((dab) => dabCoverage(dab, 0, x, y) > 0);
        const inside =
          rect !== null &&
          x >= rect.x &&
          y >= rect.y &&
          x < rect.x + rect.width &&
          y < rect.y + rect.height;
        if (covered && !inside) outside.push(`${x},${y}`);
      }
    }
    expect(outside).toEqual([]);
  });
});

describe('dabCoverage', () => {
  it('uses the preset hardness and antialiases inside the square boundary', () => {
    const dab: Dab = { x: 10, y: 10.5, size: 10, flowAlpha: 1 };
    expect(dabCoverage(dab, 1, 13, 10, 'soft-round')).toBeCloseTo(0.648);
    expect(dabCoverage(dab, 0, 13, 10, 'hard-round')).toBe(1);
    expect(dabCoverage(dab, 0, 14, 10, 'hard-round')).toBeCloseTo(0.5);
    expect(dabCoverage(dab, 1, 13, 14, 'hard-round')).toBe(0);
    expect(dabCoverage(dab, 0, 13, 14, 'square')).toBe(1);
    expect(dabCoverage(dab, 0, 14, 14, 'square')).toBeCloseTo(0.5);
    expect(dabCoverage(dab, 0, 15, 14, 'square')).toBe(0);
  });

  const dab: Dab = { x: 10, y: 10, size: 10, flowAlpha: 1 };

  it('is full inside hardness x r and zero from r outwards', () => {
    expect(dabCoverage(dab, 0.5, 9, 9)).toBe(1); // centre (9.5, 9.5), d = 0.71
    expect(dabCoverage(dab, 0.5, 11, 9)).toBe(1); // d = 1.58 < 2.5
    expect(dabCoverage(dab, 0.5, 15, 9)).toBe(0); // d = 5.52 > 5
  });

  it('keeps a 1 px anti-aliased edge on hard dabs', () => {
    expect(innerRadius(5, 1)).toBe(4);
    const edge = dabCoverage({ ...dab, x: 10, y: 10.5 }, 1, 14, 10); // d = 4.5
    expect(edge).toBe(0.5);
  });

  it('falls off monotonically from the centre on soft dabs', () => {
    const values = Array.from({ length: 5 }, (_, i) => dabCoverage(dab, 0, 10 + i, 9));
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeLessThan(values[i - 1] as number);
    }
  });
});

describe('referenceStroke', () => {
  const stamp = (count: number): Dab[] =>
    Array.from({ length: count }, () => ({ x: 4, y: 4, size: 6, flowAlpha: 1 }));

  it('multiplies the effect by the selection clip (0 = untouched, partial = scaled)', () => {
    const data = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < 64; i++) data.set([0, 0, 255, 255], i * 4);
    const clip = new Uint8Array(64);
    for (let y = 0; y < 8; y++) {
      clip[y * 8 + 3] = 255;
      clip[y * 8 + 4] = 128;
    }
    const out = referenceStroke({ width: 8, height: 8, channels: 4, data }, stamp(1), {
      ...params({ opacity: 1, color: [255, 0, 0] }),
      clip,
    });
    const at = (x: number, y: number) =>
      Array.from(out.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 4));
    expect(at(2, 4)).toEqual([0, 0, 255, 255]); // clip 0: unchanged
    expect(at(3, 4)).toEqual([255, 0, 0, 255]); // fully selected
    expect(at(4, 4)).toEqual([128, 0, 127, 255]); // half selected: half the effect
    expect(() =>
      referenceStroke({ width: 8, height: 8, channels: 4, data }, stamp(1), {
        ...params({}),
        clip: new Uint8Array(3),
      }),
    ).toThrow(RangeError);
  });

  it('clips mask strokes the same way', () => {
    const data = new Uint8Array(64).fill(255);
    const clip = new Uint8Array(64);
    clip[4 * 8 + 4] = 51;
    const out = referenceStroke({ width: 8, height: 8, channels: 1, data }, stamp(1), {
      ...params({ mode: 'erase' }),
      clip,
    });
    expect(out[4 * 8 + 4]).toBe(204);
    expect(out[4 * 8 + 3]).toBe(255);
  });

  it('caps overlapping dabs at the stroke opacity', () => {
    const buffer = { width: 8, height: 8, channels: 4 as const, data: new Uint8ClampedArray(256) };
    const out = referenceStroke(buffer, stamp(50), {
      ...params({ opacity: 0.5, hardness: 1, color: [255, 0, 0] }),
    });
    const alphas = Array.from({ length: 64 }, (_, i) => out[i * 4 + 3] ?? 0);
    expect(Math.max(...alphas)).toBe(128);
    expect(out[(4 * 8 + 4) * 4]).toBe(255); // straight red at the centre
    expect(buffer.data.every((v) => v === 0)).toBe(true); // input untouched
  });

  it('builds up flow below the cap', () => {
    const mask = referenceStrokeMask(8, 8, [stamp(1)[0] as Dab, stamp(1)[0] as Dab], 1);
    expect(mask[4 * 8 + 4]).toBe(1);
    const half = referenceStrokeMask(
      8,
      8,
      stamp(2).map((d) => ({ ...d, flowAlpha: 0.5 })),
      1,
    );
    expect(half[4 * 8 + 4]).toBeCloseTo(0.75, 12);
  });

  it('composites paint source-over in straight RGBA', () => {
    const data = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < 64; i++) data.set([0, 0, 255, 255], i * 4);
    const out = referenceStroke({ width: 8, height: 8, channels: 4, data }, stamp(1), {
      ...params({ opacity: 0.5, color: [255, 0, 0] }),
    });
    expect(Array.from(out.slice((4 * 8 + 4) * 4, (4 * 8 + 4) * 4 + 4))).toEqual([128, 0, 128, 255]);
    expect(Array.from(out.slice(0, 4))).toEqual([0, 0, 255, 255]);
  });

  it('erases alpha and clears colour under alpha 0', () => {
    const data = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < 64; i++) data.set([10, 20, 30, 200], i * 4);
    const half = referenceStroke({ width: 8, height: 8, channels: 4, data }, stamp(1), {
      ...params({ opacity: 0.5, mode: 'erase' }),
    });
    expect(Array.from(half.slice((4 * 8 + 4) * 4, (4 * 8 + 4) * 4 + 4))).toEqual([10, 20, 30, 100]);
    const full = referenceStroke({ width: 8, height: 8, channels: 4, data }, stamp(1), {
      ...params({ mode: 'erase' }),
    });
    expect(Array.from(full.slice((4 * 8 + 4) * 4, (4 * 8 + 4) * 4 + 4))).toEqual([0, 0, 0, 0]);
  });

  it('paints grey and erases to black on masks', () => {
    const data = new Uint8Array(64).fill(100);
    const target = { width: 8, height: 8, channels: 1 as const, data };
    const painted = referenceStroke(target, stamp(1), params({ color: [255, 255, 255] }));
    expect(painted[4 * 8 + 4]).toBe(255);
    const grey = referenceStroke(target, stamp(1), params({ grey: 200, opacity: 0.5 }));
    expect(grey[4 * 8 + 4]).toBe(150);
    const erased = referenceStroke(target, stamp(1), params({ mode: 'erase', opacity: 0.5 }));
    expect(erased[4 * 8 + 4]).toBe(50);
    expect(erased[0]).toBe(100);
  });

  it('rejects a buffer of the wrong length', () => {
    expect(() =>
      referenceStroke({ width: 2, height: 2, channels: 4, data: new Uint8Array(4) }, [], params()),
    ).toThrow(RangeError);
  });
});
