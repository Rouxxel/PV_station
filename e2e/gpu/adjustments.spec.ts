import { expect, test, type Page } from '@playwright/test';
import { EXTENDED_ADJUSTMENT_CASES } from '../../src/test/fixtures/adjustments/extendedCases.ts';

type AdjustmentsHarness = typeof import('../../src/test/harness/adjustments.ts');

async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['adjustments'] !== undefined);
}

/** Allowed difference per channel between the GPU and the CPU reference (8-bit levels). */
const TOLERANCE = 2;

const TYPES = ['hsl', 'curves', 'levels', 'exposure'] as const;
const VARIANTS = [
  'default',
  'typical',
  'extreme',
  'opacity-half',
  'gradient-mask',
  'blend-difference',
] as const;

const CASES = [
  ...TYPES.flatMap((type) => VARIANTS.map((variant) => `${type}-${variant}`)),
  'exposure-extreme-negative',
  'stacked-adjustments',
  'mixed-extended-stack',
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

for (const name of CASES) {
  test(`GPU adjustment layer matches the CPU reference: ${name}`, async ({ page }) => {
    const result = await page.evaluate(
      (fixture) =>
        (window.__harness?.['adjustments'] as AdjustmentsHarness).compareFixture(fixture),
      name,
    );
    expect(mismatches(result.gpu, result.cpu, result.width, TOLERANCE)).toEqual([]);
  });
}

for (const {
  adjustment: { type },
} of Object.values(EXTENDED_ADJUSTMENT_CASES)) {
  test(`GPU ${type} matches the CPU reference at mask and opacity extremes`, async ({ page }) => {
    const cases = await page.evaluate(
      (kind) =>
        (window.__harness?.['adjustments'] as AdjustmentsHarness).compareExtendedFixtures(kind),
      type,
    );
    for (const { label, result } of cases) {
      expect(mismatches(result.gpu, result.cpu, result.width, TOLERANCE), label).toEqual([]);
      expect(
        result.gpu.filter((_, index) => index % 4 === 3),
        label,
      ).toEqual(result.cpu.filter((_, index) => index % 4 === 3));
    }
  });
}

test('Vignette matches the cropped CPU reference at a nonzero document origin', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['adjustments'] as AdjustmentsHarness).compareFixture('vignette-maximum', {
      x: 10,
      y: 2,
      width: 5,
      height: 7,
    }),
  );
  expect(mismatches(result.gpu, result.cpu, result.width, TOLERANCE)).toEqual([]);
});
