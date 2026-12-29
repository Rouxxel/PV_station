import { expect, test, type Page } from '@playwright/test';

type CacheHarness = typeof import('../../src/test/harness/compositeCache.ts');

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['compositeCache'] !== undefined);
}

test.beforeEach(async ({ page }) => {
  await openHarness(page);
});

test('cached and uncached renders are byte-identical across 50 mixed edits', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).verifyByteIdentical(),
  );
  expect(result.steps).toBe(51); // the initial composite plus 50 scripted edits
  expect(result.mismatches).toEqual([]);
  // The alternating edits hit the cache at least once (repeated drags are the common case)
  // and miss often enough to prove the sequence actually exercises invalidation.
  expect(result.cacheHits).toBeGreaterThan(0);
  expect(result.cacheMisses).toBeGreaterThan(0);
});

test('metadata-only document edits reuse the retained composite', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).metadataCompositeReused(),
  );
  expect(result.compositeCount).toBe(1);
  expect(result.identical).toBe(true);
});

test('dirty-region stroke previews are byte-identical to full recomposites', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).strokePreviewByteIdentical(),
  );
  expect(result.steps).toBe(5);
  // Four non-empty batches patch the retained composite; the empty batch proves spacing-only
  // input frames do not disturb it. Any fallback to a full recomposite would make this count 0.
  expect(result.patchCount).toBe(4);
  expect(result.mismatches).toEqual([]);
});

test('the layers below a dragged adjustment composite once per drag, not once per frame', async ({
  page,
}) => {
  const trace = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).dragTrace(true),
  );
  expect(trace.layerCount).toBe(5);
  expect(trace.draggedIndex).toBe(2);
  expect(trace.frames).toHaveLength(10);

  // The first parameter change is a cache miss: the invariant prefix composites once (and is
  // cached), then the walk finishes the edited layer upward — every layer draws once in total.
  const first = trace.frames[0]!;
  expect(first.cacheMisses).toBe(1);
  expect(first.cacheHits).toBe(0);
  expect(first.draws).toBe(trace.layerCount);

  // Every following frame of the same drag hits the cache below the edited layer: only the
  // dragged layer and the two layers above it are composited again — the two layers below the
  // drag composite exactly once during the whole drag (in the first frame).
  for (const frame of trace.frames.slice(1)) {
    expect(frame.cacheHits).toBe(1);
    expect(frame.cacheMisses).toBe(0);
    expect(frame.draws).toBe(trace.layerCount - trace.draggedIndex);
    expect(frame.composites).toBe(1);
  }
});

test('an uncached drag recomposites every layer on every frame (control)', async ({ page }) => {
  const trace = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).dragTrace(false),
  );
  for (const frame of trace.frames) {
    expect(frame.cacheHits).toBe(0);
    expect(frame.cacheMisses).toBe(0);
    expect(frame.draws).toBe(trace.layerCount);
  }
});

test('the live adjustment fast path is byte-identical and draws one canvas pass per preview frame', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).liveAdjustmentPreviewByteIdentical(),
  );
  expect(result.cases).toBe(26);
  expect(result.mismatches).toEqual([]);
  // Four layers means two prefix passes plus the fused canvas pass on the first fast-path frame;
  // after that the cached prefix makes each pointer frame exactly one canvas pass. The unfused
  // control composites all four layers at document size and then presents them.
  expect(result.fastFirstDraws).toEqual(Array(26).fill(3));
  expect(result.fastSecondDraws).toEqual(Array(26).fill(1));
  expect(result.controlFirstDraws).toEqual(Array(26).fill(5));
  expect(result.controlSecondDraws).toEqual(Array(26).fill(5));
  expect(result.fallbackFastSecondDraws).toBe(result.fallbackControlSecondDraws);
  expect(result.hiddenClippedFastSecondDraws).toBe(result.hiddenClippedControlSecondDraws);
});

test('nine extended preview effects preserve document-space bytes and reject unsupported suffixes', async ({
  page,
}) => {
  const results = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).extendedSuffixPreviewByteIdentical(),
  );
  expect(results).toHaveLength(6);
  for (const result of results) {
    expect(result.mismatches, result.label).toEqual([]);
    expect(result.controlSecondDraws, result.label).toBe(11);
    if (result.expectedFastPath) {
      expect(result.secondDraws, result.label).toBe(1);
    } else {
      expect(result.secondDraws, result.label).toBeGreaterThan(1);
    }
  }
});

test('extended adjustment edits refresh cached pixels and restore the original composite', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).extendedAdjustmentCacheEdits(),
  );
  expect(result.edited).toHaveLength(9);
  expect(result.failures).toEqual([]);
});

test('the cached drag ends in the same pixels as the uncached drag', async ({ page }) => {
  const result = await page.evaluate(() =>
    (window.__harness?.['compositeCache'] as CacheHarness).dragByteIdentical(),
  );
  expect(result.differences).toBe(0);
  expect(result.identical).toBe(true);
});
