import { describe, expect, it } from 'vitest';
import {
  affineFromTransform,
  cubicWeights,
  IDENTITY_MAT3,
  invertMat3,
  multiplyMat3,
  RESAMPLE_METHODS,
  resample,
  resampleAlpha,
  rotateMap,
  scaleMap,
  translateMap,
} from './resample.ts';
import { applyMat3, type Mat3 } from './viewport.ts';

/** Deterministic LCG so fixtures are identical on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Straight RGBA8 with varied colour and partial alpha; colour under alpha 0 is 0. */
function fixture(width: number, height: number, seed: number): Uint8ClampedArray {
  const next = random(seed);
  const alphas = [0, 1, 40, 128, 200, 254, 255];
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = alphas[Math.floor(next() * alphas.length)]!;
    for (let c = 0; c < 3; c++) out[i + c] = alpha === 0 ? 0 : Math.floor(next() * 256);
    out[i + 3] = alpha;
  }
  return out;
}

function closeMatrix(actual: Mat3, expected: Mat3): void {
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 12));
}

describe('matrix helpers', () => {
  it('inverts affine matrices', () => {
    const m = affineFromTransform({
      translate: { x: 12, y: -3 },
      scale: { x: 1.5, y: -0.75 },
      rotate: 33,
      skew: { x: 10, y: -5 },
    });
    closeMatrix(multiplyMat3(m, invertMat3(m)), IDENTITY_MAT3);
    closeMatrix(multiplyMat3(invertMat3(m), m), IDENTITY_MAT3);
  });

  it('throws on singular matrices', () => {
    expect(() => invertMat3(scaleMap(0, 1))).toThrow(RangeError);
  });

  it('rotates clockwise on screen about a point and is exact at 90°', () => {
    const r = rotateMap(90, { x: 10, y: 10 });
    expect(applyMat3(r, { x: 20, y: 10 })).toEqual({ x: 10, y: 20 });
    const p = applyMat3(rotateMap(30, { x: 5, y: 5 }), { x: 5, y: 5 });
    expect(p.x).toBeCloseTo(5, 12);
    expect(p.y).toBeCloseTo(5, 12);
  });

  it('scales about an origin and composes in the documented order', () => {
    expect(applyMat3(scaleMap(2, 3, { x: 4, y: 4 }), { x: 5, y: 6 })).toEqual({ x: 6, y: 10 });
    const m = affineFromTransform({ translate: { x: 1, y: 2 }, scale: 2, rotate: 90 });
    const p = applyMat3(m, { x: 1, y: 0 }); // scale → (2, 0), rotate → (0, 2), translate
    expect(p.x).toBeCloseTo(1, 12);
    expect(p.y).toBeCloseTo(4, 12);
  });

  it('Catmull-Rom weights sum to 1 and interpolate at t = 0', () => {
    expect(cubicWeights(0)).toEqual([0, 1, 0, 0]);
    for (const t of [0.1, 0.25, 0.5, 0.9]) {
      expect(cubicWeights(t).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    }
  });
});

describe('resample', () => {
  it('is lossless for the identity map with every method (including partial alpha)', () => {
    const src = fixture(13, 9, 7);
    for (const method of RESAMPLE_METHODS) {
      expect(Array.from(resample(src, 13, 9, 13, 9, IDENTITY_MAT3, method)), method).toEqual(
        Array.from(src),
      );
    }
    const mask = Uint8Array.from(fixture(13, 9, 8).filter((_, i) => i % 4 === 0));
    for (const method of RESAMPLE_METHODS) {
      expect(Array.from(resampleAlpha(mask, 13, 9, 13, 9, IDENTITY_MAT3, method))).toEqual(
        Array.from(mask),
      );
    }
  });

  it('is an exact pixel permutation for a 90° rotation with Nearest', () => {
    const w = 7;
    const h = 4;
    const src = fixture(w, h, 3);
    // Rotate clockwise about the origin, then move the result back into view.
    const forward = multiplyMat3(translateMap(h, 0), rotateMap(90));
    const out = resample(src, w, h, h, w, invertMat3(forward), 'nearest');
    const expected = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Source (x, y) lands on destination (h − 1 − y, x).
        const d = (x * h + (h - 1 - y)) * 4;
        expected.set(src.subarray((y * w + x) * 4, (y * w + x) * 4 + 4), d);
      }
    }
    expect(Array.from(out)).toEqual(Array.from(expected));
  });

  it('averages two pixels at the midpoint with Bilinear', () => {
    const src = new Uint8ClampedArray([10, 20, 30, 255, 110, 220, 130, 255]);
    // Destination pixel 0 centre (0.5) maps to source x = 1.0, halfway between both centres.
    const out = resample(src, 2, 1, 1, 1, translateMap(0.5, 0), 'bilinear');
    expect(Array.from(out)).toEqual([60, 120, 80, 255]);
    const mask = resampleAlpha(
      Uint8Array.from([0, 255]),
      2,
      1,
      1,
      1,
      translateMap(0.5, 0),
      'bilinear',
    );
    expect(Array.from(mask)).toEqual([128]);
  });

  it('samples outside the source as transparent for every method', () => {
    const src = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    for (const method of RESAMPLE_METHODS) {
      const far = resample(src, 4, 4, 2, 2, translateMap(100, 100), method);
      expect(Array.from(far), method).toEqual(new Array(16).fill(0));
    }
    // Bilinear half a pixel past the left edge: half the weight comes from outside.
    const edge = resample(src, 4, 4, 1, 1, translateMap(-0.5, 1), 'bilinear');
    expect(Array.from(edge)).toEqual([255, 255, 255, 128]);
    // Nearest just outside the right edge is empty.
    expect(Array.from(resample(src, 4, 4, 1, 1, translateMap(3.6, 0), 'nearest'))).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('interpolates premultiplied, so alpha edges keep their colour (no dark fringe)', () => {
    // Opaque red next to fully transparent black: straight interpolation would give dark red.
    const src = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0]);
    for (const method of ['bilinear', 'bicubic'] as const) {
      const out = resample(src, 2, 1, 4, 1, invertMat3(scaleMap(2, 1)), method);
      for (let i = 0; i < 4; i++) {
        const alpha = out[i * 4 + 3]!;
        if (alpha > 0) {
          expect([out[i * 4], out[i * 4 + 1], out[i * 4 + 2]], `${method} px ${i}`).toEqual([
            255, 0, 0,
          ]);
        }
      }
      // The pixel between both centres is red at partial alpha.
      expect(out[2 * 4 + 3]!).toBeGreaterThan(0);
      expect(out[2 * 4 + 3]!).toBeLessThan(255);
    }
  });

  it('clamps Catmull-Rom overshoot to a valid colour', () => {
    const src = new Uint8ClampedArray([
      0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255,
    ]);
    const out = resample(src, 4, 1, 16, 1, invertMat3(scaleMap(4, 1)), 'bicubic');
    for (let i = 0; i < out.length; i++) {
      expect(out[i]!).toBeGreaterThanOrEqual(0);
      expect(out[i]!).toBeLessThanOrEqual(255);
    }
    // The Nearest tie at an exact pixel edge (2.5× upscale) picks the right-hand texel.
    const steps = new Uint8ClampedArray([
      0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255,
    ]);
    const tie = resample(steps, 4, 1, 10, 1, invertMat3(scaleMap(2.5, 1)), 'nearest');
    expect(tie[2 * 4]).toBe(255); // centre 2.5 → source 1.0 → texel 1 (white), not texel 0
    expect(tie[7 * 4]).toBe(255); // centre 7.5 → source 3.0 → texel 3 (white), not texel 2
  });

  it('rejects mismatched buffers', () => {
    expect(() => resample(new Uint8ClampedArray(3), 1, 1, 1, 1, IDENTITY_MAT3, 'nearest')).toThrow(
      RangeError,
    );
    expect(() => resampleAlpha(new Uint8Array(2), 1, 1, 1, 1, IDENTITY_MAT3, 'nearest')).toThrow(
      RangeError,
    );
  });

  it('runs a 1024² bicubic resample in under 2 s', () => {
    const src = fixture(1024, 1024, 11);
    const start = performance.now();
    resample(src, 1024, 1024, 1024, 1024, invertMat3(rotateMap(17, { x: 512, y: 512 })), 'bicubic');
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
