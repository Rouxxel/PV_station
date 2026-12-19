import { expect, test, type Page } from '@playwright/test';

type GlHarness = typeof import('../../src/test/harness/gl.ts');

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['gl'] !== undefined);
}

const ALPHAS = [0, 1, 128, 254, 255] as const;

/** Straight RGBA8 fixture: every alpha of interest with varied colour values, odd width. */
function fixture(width: number, height: number): number[] {
  const pixels: number[] = [];
  for (let i = 0; i < width * height; i++) {
    const alpha = ALPHAS[i % ALPHAS.length] ?? 255;
    pixels.push((i * 37 + 11) % 256, (i * 91 + 200) % 256, (255 - i * 53) & 255, alpha);
  }
  // Extremes: full white and full black at partial alpha.
  pixels.splice(4 * 1, 4, 255, 255, 255, 1);
  pixels.splice(4 * 2, 4, 0, 0, 0, 128);
  return pixels;
}

/** What a premultiplied RGBA8 store returns for a straight value: quantised c·a, then divided back. */
function rgba8Model(c: number, a: number): number {
  if (a === 0) return 0;
  return Math.round((Math.round((c * a) / 255) * 255) / a);
}

/** Largest straight-colour difference per input alpha value (one pass over the image). */
function colourErrorByAlpha(expected: number[], actual: number[]): number[] {
  const worst = new Array<number>(256).fill(0);
  for (let i = 0; i < expected.length; i += 4) {
    const alpha = expected[i + 3] ?? 0;
    for (let k = 0; k < 3; k++) {
      const error = Math.abs((expected[i + k] ?? 0) - (actual[i + k] ?? 0));
      if (error > (worst[alpha] ?? 0)) worst[alpha] = error;
    }
  }
  return worst;
}

/** Pixels whose alpha changed, or whose colour under alpha 0 did not read back as 0. */
function alphaViolations(expected: number[], actual: number[]): number[] {
  const bad: number[] = [];
  for (let i = 0; i < expected.length; i += 4) {
    const alpha = expected[i + 3];
    // Straight colour under alpha 0 is not representable in premultiplied form: it reads as 0.
    const colourOk = alpha !== 0 || (actual[i] === 0 && actual[i + 1] === 0 && actual[i + 2] === 0);
    if (actual[i + 3] !== alpha || !colourOk) bad.push(i / 4);
  }
  return bad;
}

test.beforeEach(async ({ page }) => {
  await openHarness(page);
});

test('capability report shows WebGL2 with float render targets', async ({ page }) => {
  const caps = await page.evaluate(() =>
    (window.__harness?.['gl'] as unknown as GlHarness).capabilities(),
  );
  expect(caps.webgl2).toBe(true);
  expect(caps.floatRenderTargets).toBe(true);
  expect(caps.maxTextureSize).toBeGreaterThanOrEqual(4096);
  expect(caps.maxRenderbufferSize).toBeGreaterThanOrEqual(4096);
});

test('RGBA16F upload -> readback returns the straight bytes (7x3)', async ({ page }) => {
  const input = fixture(7, 3);
  const result = await page.evaluate(
    ([pixels]) =>
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripRgba(pixels, 7, 3, {
        format: 'rgba16f',
      }),
    [input] as const,
  );
  expect(result.format).toBe('rgba16f');
  expect(result.floatFallback).toBe(false);
  expect(result.pixels).toHaveLength(input.length);
  expect(alphaViolations(input, result.pixels)).toEqual([]);
  const errors = colourErrorByAlpha(input, result.pixels);
  expect(errors[255]).toBe(0);
  for (const alpha of [1, 128, 254]) {
    expect(errors[alpha], `alpha ${alpha}`).toBeLessThanOrEqual(1);
  }
});

test('RGBA16F round trip holds for every colour at every alpha', async ({ page }) => {
  const input: number[] = [];
  for (let a = 0; a < 256; a++) {
    for (let c = 0; c < 256; c++) {
      input.push(c, 255 - c, (c * 7) & 255, a);
    }
  }
  const result = await page.evaluate(
    ([pixels]) =>
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripRgba(pixels, 256, 256, {
        format: 'rgba16f',
      }),
    [input] as const,
  );
  expect(alphaViolations(input, result.pixels)).toEqual([]);
  const errors = colourErrorByAlpha(input, result.pixels);
  expect(errors[255]).toBe(0);
  expect(Math.max(...errors.slice(1, 255))).toBeLessThanOrEqual(1);
});

test('forced RGBA8 fallback round-trips within the premultiplied quantisation', async ({
  page,
}) => {
  const input = fixture(7, 3);
  const result = await page.evaluate(
    ([pixels]) =>
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripRgba(pixels, 7, 3, {
        format: 'rgba16f',
        forceRgba8: true,
      }),
    [input] as const,
  );
  expect(result.format).toBe('rgba8');
  expect(result.floatFallback).toBe(true);
  expect(alphaViolations(input, result.pixels)).toEqual([]);
  const errors = colourErrorByAlpha(input, result.pixels);
  expect(errors[255]).toBe(0);
  // ±1 wherever 8-bit premultiplied storage can hold it (alpha >= 86) ...
  expect(errors[128]).toBeLessThanOrEqual(1);
  expect(errors[254]).toBeLessThanOrEqual(1);
  // ... and exactly the quantisation model everywhere, including alpha 1 where c·a/255 < 1.
  const model = input.map((value, i) =>
    i % 4 === 3 ? value : rgba8Model(value, input[i - (i % 4) + 3] ?? 0),
  );
  expect(result.pixels).toEqual(model);
});

test('readback of a sub-rectangle returns the matching rows', async ({ page }) => {
  const input = fixture(7, 3);
  const rect = { x: 2, y: 1, width: 3, height: 2 };
  const [full, part] = await page.evaluate(
    ([pixels, r]) => [
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripRgba(pixels, 7, 3).pixels,
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripRgba(pixels, 7, 3, { rect: r })
        .pixels,
    ],
    [input, rect] as const,
  );
  const expected: number[] = [];
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    expected.push(...full.slice((y * 7 + rect.x) * 4, (y * 7 + rect.x + rect.width) * 4));
  }
  expect(part).toEqual(expected);
});

test('r8 masks round-trip exactly, including odd widths', async ({ page }) => {
  const small = Array.from({ length: 7 * 3 }, (_, i) => [0, 1, 127, 128, 254, 255][i % 6] ?? 0);
  const all = Array.from({ length: 13 * 20 }, (_, i) => i % 256);
  const [smallOut, allOut, rectOut] = await page.evaluate(
    ([a, b]) => [
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripMask(a, 7, 3),
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripMask(b, 13, 20),
      (window.__harness?.['gl'] as unknown as GlHarness).roundTripMask(b, 13, 20, {
        x: 3,
        y: 5,
        width: 5,
        height: 1,
      }),
    ],
    [small, all] as const,
  );
  expect(smallOut).toEqual(small);
  expect(allOut).toEqual(all);
  expect(rectOut).toEqual(all.slice(5 * 13 + 3, 5 * 13 + 8));
});

test('the pool reuses released textures of the same format and size', async ({ page }) => {
  const reuse = await page.evaluate(() =>
    (window.__harness?.['gl'] as unknown as GlHarness).poolReuse(),
  );
  expect(reuse).toEqual({ sameSize: true, otherSize: false, otherFormat: false });
});

test('the fullscreen triangle covers every texel of a render target', async ({ page }) => {
  const pixels = await page.evaluate(() =>
    (window.__harness?.['gl'] as unknown as GlHarness).fillWithTriangle(
      [0.25, 0.125, 0, 0.5],
      5,
      3,
    ),
  );
  const expected = Array.from({ length: 15 }, () => [128, 64, 0, 128]).flat();
  expect(pixels).toEqual(expected);
});

test('shader compile errors name the stage and quote the offending line', async ({ page }) => {
  const source = [
    '#version 300 es',
    'precision highp float;',
    'out vec4 outColor;',
    'void main() {',
    '  outColor = vec4(undefinedThing, 1.0);',
    '}',
  ].join('\n');
  const error = await page.evaluate(
    ([src]) => (window.__harness?.['gl'] as unknown as GlHarness).compileErrorOf('fragment', src),
    [source] as const,
  );
  expect(error?.name).toBe('ShaderCompileError');
  expect(error?.message).toContain('fragment shader failed to compile');
  expect(error?.message).toContain('undefinedThing');
  expect(error?.message).toMatch(/> 5 \| {3}outColor = vec4\(undefinedThing, 1\.0\);/);

  const valid = await page.evaluate(() =>
    (window.__harness?.['gl'] as unknown as GlHarness).compileErrorOf(
      'vertex',
      '#version 300 es\nvoid main() { gl_Position = vec4(0.0); }\n',
    ),
  );
  expect(valid).toBeNull();
});

test('context loss and restore reach the callbacks', async ({ page }) => {
  const events = await page.evaluate(() =>
    (window.__harness?.['gl'] as unknown as GlHarness).simulateContextLoss(),
  );
  expect(events).toEqual(['lost:true', 'restored:false:true']);
});
