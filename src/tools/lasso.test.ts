import { describe, expect, it } from 'vitest';
import { previewOutline } from '../render/passes/selection.pass';
import { constrain45, lassoOptionsSchema } from './lasso';

describe('constrain45', () => {
  it('snaps to the nearest 45° direction by projection', () => {
    expect(constrain45({ x: 0, y: 0 }, { x: 10, y: 2 })).toEqual({ x: 10, y: 0 });
    expect(constrain45({ x: 5, y: 5 }, { x: 4, y: -5 })).toEqual({ x: 5, y: -5 });
    const d = constrain45({ x: 0, y: 0 }, { x: 10, y: 8 });
    expect(d.x).toBeCloseTo(9, 9);
    expect(d.y).toBeCloseTo(9, 9);
    expect(constrain45({ x: 1, y: 1 }, { x: 1, y: 1 })).toEqual({ x: 1, y: 1 });
  });
});

describe('lassoOptionsSchema', () => {
  it('offers mode, feather and anti-alias (on by default)', () => {
    const schema = lassoOptionsSchema();
    expect(schema.map((o) => o.key)).toEqual(['mode', 'feather', 'antiAlias']);
    expect(schema.find((o) => o.key === 'antiAlias')?.default).toBe(true);
  });
});

describe('previewOutline (path)', () => {
  const points = [
    { x: 0, y: 0 },
    { x: 4, y: 0 },
    { x: 4, y: 3 },
  ];

  it('draws an open polyline segment by segment', () => {
    const outline = previewOutline({ shape: 'path', points, closed: false, replaces: true }, 1);
    expect(Array.from(outline)).toEqual([0, 0, 4, 0, 4, 0, 4, 3]);
  });

  it('closes the path back to its start when asked', () => {
    const outline = previewOutline({ shape: 'path', points, closed: true, replaces: true }, 1);
    expect(Array.from(outline)).toEqual([0, 0, 4, 0, 4, 0, 4, 3, 4, 3, 0, 0]);
  });

  it('draws nothing for fewer than two points', () => {
    const outline = previewOutline(
      { shape: 'path', points: [{ x: 1, y: 1 }], closed: false, replaces: false },
      1,
    );
    expect(outline.length).toBe(0);
  });
});
