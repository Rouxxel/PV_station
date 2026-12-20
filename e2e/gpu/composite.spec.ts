import { expect, test, type Page } from '@playwright/test';

type CompositeHarness = typeof import('../../src/test/harness/composite.ts');

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['composite'] !== undefined);
}

/** Allowed difference per channel between the GPU and the CPU reference (8-bit levels). */
const TOLERANCE = 2;

const BLEND_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'soft-light',
  'hard-light',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'difference',
  'exclusion',
] as const;

const EDGE_FIXTURES = [
  'blend-over-transparent',
  'semi-over-semi-opacity',
  'transparent-pixels',
  'alpha-1',
  'alpha-254',
  'alpha-ramp',
  'transparent-edges',
  'off-canvas',
  'mask-enabled',
  'mask-disabled',
  'mask-document-space',
  'opacity-half',
  'opacity-half-alone',
  'hidden-layer',
  'empty-stack',
  'mixed-stack',
  'mixed-stack-rect',
] as const;

const ALL_FIXTURES = [
  ...BLEND_MODES.flatMap((mode) => [`opaque-${mode}`, `semi-${mode}`]),
  ...EDGE_FIXTURES,
];

/**
 * Channels further apart than `tolerance`, as readable strings (first 10 plus a count), so a
 * whole image is checked with one assertion. Colour is not compared where either side's alpha is
 * 0: it is stored as 0 there, so an alpha that rounds to 0 on one side and 1 on the other (within
 * tolerance) would otherwise flag the whole colour.
 */
function mismatches(
  actual: readonly number[],
  expected: readonly number[],
  width: number,
  tolerance: number,
): string[] {
  if (actual.length !== expected.length) {
    return [`length ${actual.length} vs expected ${expected.length}`];
  }
  const found: string[] = [];
  let count = 0;
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i] ?? -1;
    const e = expected[i] ?? -1;
    const alphaIndex = i - (i % 4) + 3;
    const transparent = i % 4 !== 3 && (actual[alphaIndex] === 0 || expected[alphaIndex] === 0);
    if (!transparent && Math.abs(a - e) > tolerance) {
      count++;
      if (found.length < 10) {
        const pixel = Math.floor(i / 4);
        found.push(`(${pixel % width},${Math.floor(pixel / width)}) ch${i % 4}: ${a} vs ${e}`);
      }
    }
  }
  if (count > found.length) found.push(`... ${count - found.length} more`);
  return found;
}

test.beforeEach(async ({ page }) => {
  await openHarness(page);
});

test('the harness exposes exactly the fixtures this spec checks', async ({ page }) => {
  const names = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).fixtureNames(),
  );
  expect([...names].sort()).toEqual([...ALL_FIXTURES].sort());
});

for (const name of ALL_FIXTURES) {
  test(`GPU composite matches the CPU reference: ${name}`, async ({ page }) => {
    const result = await page.evaluate(
      (fixture) => (window.__harness?.['composite'] as CompositeHarness).compareFixture(fixture),
      name,
    );
    expect(result.gpu.length).toBe(result.width * result.height * 4);
    expect(mismatches(result.gpu, result.cpu, result.width, TOLERANCE)).toEqual([]);
  });
}

test('compositeLayers matches the CPU reference and accepts extra buffers', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).compareCompositeLayers(),
  );
  expect(mismatches(result.gpu, result.cpu, 17, TOLERANCE)).toEqual([]);
});

test('groups composite on the CPU while the GPU still refuses them', async ({ page }) => {
  // The CPU oracle supports groups and clipping since M8-01; the GPU compositor
  // catches up in M8-02, which replaces this test with GPU/CPU parity cases.
  const errors = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).unsupportedErrors(),
  );
  expect(errors.cpu).toBe('no error');
  expect(errors.gpu).toBe('NotYetSupportedError:GROUP');
});

test('render() draws only when the document, a buffer or the viewport changed', async ({
  page,
}) => {
  const trace = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).drawCountTrace(),
  );
  const step = (name: string) => {
    const index = trace.findIndex((entry) => entry.step === name);
    expect(index, name).toBeGreaterThanOrEqual(0);
    return { entry: trace[index]!, previous: trace[index - 1] };
  };

  const first = step('first render');
  expect(first.entry.drew).toBe(true);
  expect(first.entry.drawCount).toBeGreaterThan(0);
  expect(first.entry.uploadCount).toBe(2);

  for (const name of [
    'render again',
    'same document, equal viewport',
    'render after viewport change',
    'render after upload',
  ]) {
    const { entry, previous } = step(name);
    expect(entry.drew, name).toBe(false);
    expect(entry.drawCount, name).toBe(previous?.drawCount);
    expect(entry.uploadCount, name).toBe(previous?.uploadCount);
  }

  // A viewport change redraws the screen from the cached composite.
  const viewport = step('viewport changed');
  expect(viewport.entry.drew).toBe(true);
  expect(viewport.entry.drawCount).toBeGreaterThan(viewport.previous!.drawCount);
  expect(viewport.entry.compositeCount).toBe(viewport.previous!.compositeCount);

  // A replaced buffer re-uploads only that buffer and recomposites.
  for (const name of ['buffer replaced', 'uploadBuffer']) {
    const { entry, previous } = step(name);
    expect(entry.drew, name).toBe(true);
    expect(entry.drawCount, name).toBeGreaterThan(previous!.drawCount);
    expect(entry.compositeCount, name).toBe(previous!.compositeCount + 1);
    expect(entry.uploadCount, name).toBe(previous!.uploadCount + 1);
  }
});

test('a 1-px checker document maps 1:1 onto canvas pixels at 100 % zoom and DPR 1', async ({
  page,
}) => {
  const init = { docWidth: 7, docHeight: 5, canvasWidth: 12, canvasHeight: 9, panX: 3, panY: 2 };
  const canvas = await page.evaluate(
    (options) => (window.__harness?.['composite'] as CompositeHarness).renderPixelChecker(options),
    init,
  );
  expect([canvas.width, canvas.height]).toEqual([init.canvasWidth, init.canvasHeight]);

  const expected: number[] = [];
  for (let y = 0; y < init.canvasHeight; y++) {
    for (let x = 0; x < init.canvasWidth; x++) {
      const dx = x - init.panX;
      const dy = y - init.panY;
      const inside = dx >= 0 && dy >= 0 && dx < init.docWidth && dy < init.docHeight;
      if (!inside) {
        expected.push(0, 0, 0, 0); // pasteboard: transparent, left to CSS
      } else {
        const value = (dx + dy) % 2 === 0 ? 0 : 255;
        expected.push(value, value, value, 255);
      }
    }
  }
  expect(mismatches(canvas.pixels, expected, canvas.width, 0)).toEqual([]);
});

test('transparent document pixels show an 8 px grey checkerboard in screen space', async ({
  page,
}) => {
  const size = 32;
  const canvas = await page.evaluate(
    (n) => (window.__harness?.['composite'] as CompositeHarness).renderTransparency(n),
    size,
  );
  const alpha = 128 / 255;
  const expected: number[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const grey = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? 0xa0 : 0x80;
      if (x < size / 2) {
        expected.push(grey, grey, grey, 255);
      } else {
        // 50 % red over the checkerboard.
        const under = grey * (1 - alpha);
        expected.push(Math.round(255 * alpha + under), Math.round(under), Math.round(under), 255);
      }
    }
  }
  expect(mismatches(canvas.pixels, expected, size, 1)).toEqual([]);
});
