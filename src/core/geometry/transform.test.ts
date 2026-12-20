import { describe, expect, it } from 'vitest';
import { invertMat3 } from './resample.ts';
import {
  canonicalFields,
  decomposeTransform,
  flipFields,
  handlePositions,
  hitTestTransform,
  identityFields,
  insideTransform,
  isIdentity,
  normalizeAngle,
  quadBounds,
  rotateByDrag,
  scaleByHandle,
  transformMatrix,
  transformQuad,
  type TransformFields,
} from './transform.ts';
import { applyMat3, type Mat3 } from './viewport.ts';

const RECT = { x: 10, y: 20, width: 40, height: 20 };

function closeFields(actual: TransformFields, expected: TransformFields, digits = 9): void {
  expect(actual.x).toBeCloseTo(expected.x, digits);
  expect(actual.y).toBeCloseTo(expected.y, digits);
  expect(actual.scaleX).toBeCloseTo(expected.scaleX, digits);
  expect(actual.scaleY).toBeCloseTo(expected.scaleY, digits);
  expect(normalizeAngle(actual.angle - expected.angle)).toBeCloseTo(0, digits);
}

function closeMatrix(actual: Mat3, expected: Mat3): void {
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 9));
}

function closePoint(actual: { x: number; y: number }, x: number, y: number): void {
  expect(actual.x).toBeCloseTo(x, 9);
  expect(actual.y).toBeCloseTo(y, 9);
}

describe('transform matrix', () => {
  it('is the identity for identity fields', () => {
    closeMatrix(transformMatrix(RECT, identityFields(RECT)), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(isIdentity(RECT, identityFields(RECT))).toBe(true);
    expect(isIdentity(RECT, { ...identityFields(RECT), angle: 360 })).toBe(true);
    expect(isIdentity(RECT, { ...identityFields(RECT), scaleX: -1 })).toBe(false);
  });

  it('scales, rotates and moves about the source centre', () => {
    const m = transformMatrix(RECT, { x: 100, y: 50, scaleX: 2, scaleY: 0.5, angle: 90 });
    // The centre lands on (x, y).
    closePoint(applyMat3(m, { x: 30, y: 30 }), 100, 50);
    // The top-left corner: (−20, −10) from the centre → scaled (−40, −5) → turned 90° clockwise
    // (x, y) → (−y, x) = (5, −40).
    closePoint(applyMat3(m, { x: 10, y: 20 }), 105, 10);
  });

  const cases: [string, TransformFields][] = [
    ['plain move', { x: 3, y: -7, scaleX: 1, scaleY: 1, angle: 0 }],
    ['non-uniform scale', { x: 31, y: 29, scaleX: 1.75, scaleY: 0.4, angle: 0 }],
    ['rotation', { x: 12.5, y: 40, scaleX: 1.2, scaleY: 1.2, angle: 33.5 }],
    ['negative rotation', { x: 0, y: 0, scaleX: 0.3, scaleY: 2, angle: -170 }],
    ['horizontal flip', { x: 30, y: 30, scaleX: -1, scaleY: 1, angle: 0 }],
    ['flip + rotation', { x: 5, y: 6, scaleX: -2.5, scaleY: 0.75, angle: 120 }],
    ['half turn', { x: 30, y: 30, scaleX: 1, scaleY: 1, angle: 180 }],
  ];

  it.each(cases)('round-trips canonical fields: %s', (_, fields) => {
    const m = transformMatrix(RECT, fields);
    const back = decomposeTransform(RECT, m);
    closeFields(back, fields);
    closeMatrix(transformMatrix(RECT, back), m);
  });

  it('round-trips vertical flips through their canonical form', () => {
    const flippedV: TransformFields = { x: 30, y: 30, scaleX: 1.5, scaleY: -0.5, angle: 20 };
    const m = transformMatrix(RECT, flippedV);
    const back = decomposeTransform(RECT, m);
    closeFields(back, canonicalFields(flippedV));
    expect(back.scaleX).toBeLessThan(0);
    expect(back.scaleY).toBeGreaterThan(0);
    closeMatrix(transformMatrix(RECT, back), m);
    // Both flips = a half turn.
    const both = decomposeTransform(
      RECT,
      transformMatrix(RECT, { x: 30, y: 30, scaleX: -1, scaleY: -1, angle: 0 }),
    );
    closeFields(both, { x: 30, y: 30, scaleX: 1, scaleY: 1, angle: 180 });
  });

  it('rejects singular matrices', () => {
    expect(() =>
      decomposeTransform(RECT, transformMatrix(RECT, { ...identityFields(RECT), scaleX: 0 })),
    ).toThrow(RangeError);
  });

  it('normalises angles into (−180, 180]', () => {
    expect(normalizeAngle(180)).toBe(180);
    expect(normalizeAngle(-180)).toBe(180);
    expect(normalizeAngle(190)).toBe(-170);
    expect(normalizeAngle(-725)).toBe(-5);
    expect(Object.is(normalizeAngle(-360), 0)).toBe(true);
  });
});

describe('bounding quad', () => {
  it('is the source rectangle without a transform', () => {
    const quad = transformQuad(RECT, identityFields(RECT));
    closePoint(quad[0], 10, 20);
    closePoint(quad[1], 50, 20);
    closePoint(quad[2], 50, 40);
    closePoint(quad[3], 10, 40);
    expect(quadBounds(quad)).toEqual(RECT);
  });

  it('follows scale and flips (corner names stay in the source frame)', () => {
    const quad = transformQuad(RECT, { x: 30, y: 30, scaleX: -2, scaleY: 1, angle: 0 });
    closePoint(quad[0], 70, 20); // nw went right
    closePoint(quad[1], -10, 20);
    expect(quadBounds(quad)).toEqual({ x: -10, y: 20, width: 80, height: 20 });
  });

  it('turns a square by 45° into a diamond', () => {
    const square = { x: 0, y: 0, width: 2, height: 2 };
    const quad = transformQuad(square, { x: 1, y: 1, scaleX: 1, scaleY: 1, angle: 45 });
    const r = Math.SQRT2;
    closePoint(quad[0], 1, 1 - r); // top-left corner rotates clockwise up to the top
    closePoint(quad[1], 1 + r, 1);
    closePoint(quad[2], 1, 1 + r);
    closePoint(quad[3], 1 - r, 1);
    const bounds = quadBounds(quad);
    expect(bounds.width).toBeCloseTo(2 * r, 12);
    expect(bounds.height).toBeCloseTo(2 * r, 12);
  });

  it('places the edge handles at the side midpoints', () => {
    const handles = handlePositions(RECT, { x: 30, y: 30, scaleX: 1, scaleY: 1, angle: 90 });
    // 90° clockwise: the top edge midpoint (30, 20) goes to the right of the centre.
    closePoint(handles.n, 40, 30);
    closePoint(handles.e, 30, 50);
  });
});

describe('hit testing', () => {
  const options = { tolerance: 3, rotateReach: 10 };
  const fields = identityFields(RECT);

  it('finds handles, the inside and the rotate zone', () => {
    expect(hitTestTransform(RECT, fields, { x: 11, y: 21 }, options)).toEqual({
      kind: 'scale',
      handle: 'nw',
    });
    expect(hitTestTransform(RECT, fields, { x: 30, y: 41 }, options)).toEqual({
      kind: 'scale',
      handle: 's',
    });
    expect(hitTestTransform(RECT, fields, { x: 25, y: 30 }, options)).toEqual({ kind: 'move' });
    expect(hitTestTransform(RECT, fields, { x: 58, y: 45 }, options)).toEqual({
      kind: 'rotate',
    });
    expect(hitTestTransform(RECT, fields, { x: 100, y: 100 }, options)).toBeNull();
  });

  it('works on rotated and flipped boxes', () => {
    const turned: TransformFields = { x: 30, y: 30, scaleX: -1, scaleY: 1, angle: 90 };
    const handles = handlePositions(RECT, turned);
    expect(hitTestTransform(RECT, turned, handles.se, options)).toEqual({
      kind: 'scale',
      handle: 'se',
    });
    expect(insideTransform(RECT, turned, { x: 30, y: 45 })).toBe(true);
    expect(insideTransform(RECT, turned, { x: 45, y: 30 })).toBe(false);
  });
});

describe('handle drags', () => {
  const start = identityFields(RECT);
  const free = { proportional: false, fromCentre: false };

  it('scales from the opposite handle', () => {
    const next = scaleByHandle(RECT, start, 'se', { x: 90, y: 60 }, free);
    closeFields(next, { x: 50, y: 40, scaleX: 2, scaleY: 2, angle: 0 });
    // nw stays put.
    closePoint(transformQuad(RECT, next)[0], 10, 20);
  });

  it('keeps the aspect ratio by default', () => {
    const next = scaleByHandle(
      RECT,
      start,
      'se',
      { x: 90, y: 30 },
      { ...free, proportional: true },
    );
    expect(next.scaleX).toBeCloseTo(next.scaleY, 12);
    closePoint(transformQuad(RECT, next)[0], 10, 20);
  });

  it('scales an edge alone (free) or both axes (proportional)', () => {
    const edge = scaleByHandle(RECT, start, 'e', { x: 70, y: 99 }, free);
    closeFields(edge, { x: 40, y: 30, scaleX: 1.5, scaleY: 1, angle: 0 });
    const both = scaleByHandle(RECT, start, 'e', { x: 70, y: 99 }, { ...free, proportional: true });
    closeFields(both, { x: 40, y: 30, scaleX: 1.5, scaleY: 1.5, angle: 0 });
  });

  it('scales about the centre with Alt', () => {
    const next = scaleByHandle(RECT, start, 'e', { x: 60, y: 30 }, { ...free, fromCentre: true });
    closeFields(next, { x: 30, y: 30, scaleX: 1.5, scaleY: 1, angle: 0 });
  });

  it('flips when dragged past the anchor and never collapses', () => {
    const flipped = scaleByHandle(RECT, start, 'e', { x: -10, y: 30 }, free);
    expect(flipped.scaleX).toBeCloseTo(-0.5, 12);
    const collapsed = scaleByHandle(RECT, start, 'e', { x: 10, y: 30 }, free);
    expect(Math.abs(collapsed.scaleX * RECT.width)).toBeCloseTo(1, 12);
  });

  it('drags in the rotated frame of the box', () => {
    const turned: TransformFields = { ...start, angle: 90 };
    const handles = handlePositions(RECT, turned);
    // Pull the e handle (now below the centre) 20 px further down: width 40 → 60.
    const next = scaleByHandle(RECT, turned, 'e', { x: handles.e.x, y: handles.e.y + 20 }, free);
    expect(next.scaleX).toBeCloseTo(1.5, 12);
    expect(next.scaleY).toBeCloseTo(1, 12);
    const w = handlePositions(RECT, next).w;
    closePoint(w, handlePositions(RECT, turned).w.x, handlePositions(RECT, turned).w.y);
  });

  it('rotates about the centre, with 15° steps on Shift', () => {
    const rotated = rotateByDrag(start, { x: 40, y: 30 }, { x: 30, y: 40 }, false);
    expect(rotated.angle).toBeCloseTo(90, 12);
    const snapped = rotateByDrag(start, { x: 40, y: 30 }, { x: 40, y: 33 }, true);
    expect(snapped.angle).toBe(15);
  });

  it('flips along the box axes', () => {
    expect(flipFields(start, 'horizontal').scaleX).toBe(-1);
    expect(flipFields(start, 'vertical').scaleY).toBe(-1);
    // A flip keeps the box where it is.
    const m = transformMatrix(RECT, flipFields(start, 'horizontal'));
    closePoint(applyMat3(invertMat3(m), { x: 10, y: 20 }), 50, 20);
  });
});
