import { describe, expect, it } from 'vitest';
import { buildCurveLut } from './curves';
import type { CurvePoint } from './types';

function points(coords: readonly (readonly [number, number])[]): CurvePoint[] {
  return coords.map(([x, y]) => ({ x, y }));
}

function expectMonotoneNonDecreasing(lut: Uint8Array): void {
  for (let i = 1; i < lut.length; i++) {
    expect(lut[i]).toBeGreaterThanOrEqual(lut[i - 1]!);
  }
}

describe('buildCurveLut: validation', () => {
  it('rejects fewer than 2 points', () => {
    expect(() => buildCurveLut(points([[0, 0]]))).toThrow(RangeError);
    expect(() => buildCurveLut([])).toThrow(RangeError);
  });

  it('rejects more than 16 points', () => {
    const seventeen = points(Array.from({ length: 17 }, (_, i) => [i * 15, i * 15] as const));
    expect(seventeen[16]!.x).toBeLessThanOrEqual(255);
    expect(() => buildCurveLut(seventeen)).toThrow(RangeError);
  });

  it('accepts exactly 16 points', () => {
    const sixteen = points(Array.from({ length: 16 }, (_, i) => [i * 17, i * 17] as const));
    expect(() => buildCurveLut(sixteen)).not.toThrow();
  });

  it('rejects duplicate x values', () => {
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [100, 100],
          [100, 200],
          [255, 255],
        ]),
      ),
    ).toThrow(RangeError);
  });

  it('rejects unsorted (decreasing) x values', () => {
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [200, 100],
          [100, 200],
          [255, 255],
        ]),
      ),
    ).toThrow(RangeError);
  });

  it('rejects coordinates outside 0..255', () => {
    expect(() =>
      buildCurveLut(
        points([
          [-1, 0],
          [255, 255],
        ]),
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [256, 255],
        ]),
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildCurveLut(
        points([
          [0, -1],
          [255, 255],
        ]),
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [255, 300],
        ]),
      ),
    ).toThrow(RangeError);
  });

  it('rejects non-finite coordinates', () => {
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [255, Number.NaN],
        ]),
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildCurveLut(
        points([
          [0, 0],
          [Number.POSITIVE_INFINITY, 255],
        ]),
      ),
    ).toThrow(RangeError);
  });
});

describe('buildCurveLut: two points are linear', () => {
  it('the identity curve reproduces the input exactly', () => {
    const lut = buildCurveLut(
      points([
        [0, 0],
        [255, 255],
      ]),
    );
    expect(lut).toHaveLength(256);
    for (let i = 0; i < 256; i++) expect(lut[i]).toBe(i);
  });

  it('the inverse linear curve maps i to 255 - i', () => {
    const lut = buildCurveLut(
      points([
        [0, 255],
        [255, 0],
      ]),
    );
    for (let i = 0; i < 256; i++) expect(lut[i]).toBe(255 - i);
  });

  it('interpolates linearly between non-endpoint x values', () => {
    const lut = buildCurveLut(
      points([
        [50, 100],
        [200, 150],
      ]),
    );
    expect(lut[50]).toBe(100);
    expect(lut[125]).toBe(125);
    expect(lut[200]).toBe(150);
  });
});

describe('buildCurveLut: endpoint clamping', () => {
  it('clamps inputs outside the control-point x range to the endpoint y', () => {
    const lut = buildCurveLut(
      points([
        [50, 100],
        [200, 150],
      ]),
    );
    for (let i = 0; i < 50; i++) expect(lut[i]).toBe(100);
    for (let i = 200; i < 256; i++) expect(lut[i]).toBe(150);
  });

  it('a curve starting at x 0 with a raised first point clamps nothing', () => {
    const lut = buildCurveLut(
      points([
        [0, 40],
        [255, 200],
      ]),
    );
    expect(lut[0]).toBe(40);
    expect(lut[255]).toBe(200);
  });
});

describe('buildCurveLut: cubic interpolation', () => {
  it('passes exactly through every integer control point', () => {
    const ctrl = points([
      [0, 0],
      [64, 90],
      [128, 200],
      [192, 160],
      [255, 255],
    ]);
    const lut = buildCurveLut(ctrl);
    for (const p of ctrl) {
      expect(lut[Math.round(p.x)]).toBe(Math.round(p.y));
    }
  });

  it('is deterministic: identical input gives identical bytes', () => {
    const ctrl = points([
      [0, 10],
      [30, 200],
      [100, 60],
      [190, 220],
      [255, 250],
    ]);
    const a = buildCurveLut(ctrl);
    const b = buildCurveLut(ctrl);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('keeps every entry inside 0..255 even for aggressive non-monotone shapes', () => {
    const lut = buildCurveLut(
      points([
        [0, 0],
        [60, 255],
        [120, 0],
        [180, 255],
        [255, 0],
      ]),
    );
    for (const value of lut) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(255);
    }
  });
});

describe('buildCurveLut: monotonicity', () => {
  const monotoneFixtures: readonly (readonly [number, number])[][] = [
    [
      [0, 0],
      [255, 255],
    ],
    [
      [0, 0],
      [64, 100],
      [128, 100],
      [192, 200],
      [255, 255],
    ], // plateau in the middle
    [
      [0, 0],
      [80, 0],
      [160, 0],
      [255, 255],
    ], // plateau at the bottom
    [
      [0, 100],
      [100, 100],
      [255, 100],
    ], // one long plateau
    [
      [0, 0],
      [16, 30],
      [32, 60],
      [48, 90],
      [64, 120],
      [80, 140],
      [96, 160],
      [112, 180],
      [128, 190],
      [144, 200],
      [160, 210],
      [176, 220],
      [192, 230],
      [208, 240],
      [224, 250],
      [255, 255],
    ], // 16 points
    [
      [0, 0],
      [255, 10],
    ], // shallow
    [
      [0, 250],
      [128, 251],
      [255, 255],
    ], // shallow top
  ];

  it.each(monotoneFixtures.map((fixture, index) => [index + 1, fixture] as const))(
    'is monotone non-decreasing for monotone input points (fixture %i)',
    (_n, fixture) => {
      expectMonotoneNonDecreasing(buildCurveLut(points(fixture)));
    },
  );

  it('is monotone non-increasing for monotone decreasing input points', () => {
    const lut = buildCurveLut(
      points([
        [0, 255],
        [64, 200],
        [128, 200],
        [192, 100],
        [255, 0],
      ]),
    );
    for (let i = 1; i < lut.length; i++) {
      expect(lut[i]).toBeLessThanOrEqual(lut[i - 1]!);
    }
  });

  it('respects a plateau exactly: entries across it are constant', () => {
    const lut = buildCurveLut(
      points([
        [0, 0],
        [64, 100],
        [128, 100],
        [255, 255],
      ]),
    );
    for (let i = 64; i <= 128; i++) expect(lut[i]).toBe(100);
  });
});

describe('buildCurveLut: extreme shapes stay finite and clamped', () => {
  it('all points at 0 produce a zero LUT', () => {
    const lut = buildCurveLut(
      points([
        [0, 0],
        [128, 0],
        [255, 0],
      ]),
    );
    expect(Array.from(lut)).toEqual(new Array(256).fill(0));
  });

  it('all points at 255 produce a full LUT', () => {
    const lut = buildCurveLut(
      points([
        [0, 255],
        [128, 255],
        [255, 255],
      ]),
    );
    expect(Array.from(lut)).toEqual(new Array(256).fill(255));
  });
});
