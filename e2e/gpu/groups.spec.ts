import { expect, test, type Page } from '@playwright/test';

type CompositeHarness = typeof import('../../src/test/harness/composite.ts');

async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['composite'] !== undefined);
}

/** Allowed difference per channel between the GPU and the CPU reference (8-bit levels). */
const TOLERANCE = 2;

/**
 * Channels further apart than `tolerance`, as readable strings. Colour is ignored where either
 * alpha byte is 0 for the same reason as in composite.spec.ts: transparent colour is stored as 0.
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

test('GPU composite matches the CPU reference for every group and clipping fixture', async ({
  page,
}) => {
  const names = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).groupFixtureNames(),
  );
  expect(names.length).toBeGreaterThan(0);

  const failures: string[] = [];
  for (const name of names) {
    const result = await page.evaluate(
      (fixture) =>
        (window.__harness?.['composite'] as CompositeHarness).compareGroupFixture(fixture),
      name,
    );
    expect(result.gpu.length).toBe(result.width * result.height * 4);
    const bad = mismatches(result.gpu, result.cpu, result.width, TOLERANCE);
    if (bad.length > 0) failures.push(`${name}: ${bad.join('; ')}`);
  }
  expect(failures).toEqual([]);
});

test('nested group buffer identities participate in composite cache keys', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).verifyNestedGroupCache(),
  );
  expect(result.steps).toBe(5);
  expect(result.mismatches).toEqual([]);
  expect(result.cacheHits).toBeGreaterThan(0);
  expect(result.cacheMisses).toBeGreaterThan(0);
});

test('cache boundaries do not split a clipping chain', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['composite'] as CompositeHarness).verifyClippingCache(),
  );
  expect(result.steps).toBe(5);
  expect(result.mismatches).toEqual([]);
  expect(result.cacheHits).toBeGreaterThan(0);
  expect(result.cacheMisses).toBeGreaterThan(0);
});
