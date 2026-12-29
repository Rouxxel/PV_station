import { expect, test } from '@playwright/test';
import { benchmarkDocumentSpec } from './fixtures';
import { createBenchmarkDocument } from './openDocument';

declare global {
  interface Window {
    autosaveTaskProbe?: {
      observer: PerformanceObserver;
      tasks: PerformanceEntry[];
    };
  }
}

test('idle responsiveness during the PRD 4K autosave', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();

  await page.evaluate(() => {
    if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) {
      throw new Error('Chromium Long Tasks instrumentation is unavailable');
    }
    const tasks: PerformanceEntry[] = [];
    const observer = new PerformanceObserver((entries) => tasks.push(...entries.getEntries()));
    observer.observe({ type: 'longtask' });
    window.autosaveTaskProbe = { observer, tasks };
  });
  const id = await createBenchmarkDocument(page, benchmarkDocumentSpec());

  const result = await page.evaluate(async (docId) => {
    const { tasks, observer } = window.autosaveTaskProbe!;
    const { newDocument, markDirty } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    const { autosaveNow, readRecoveryIndex } = (await import(
      '/src/io/autosave.ts' as string
    )) as typeof import('../../src/io/autosave');
    const afterPaint = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );

    // Keep the 4K document idle in the background throughout the observed interval.
    newDocument({ name: 'Foreground editor', width: 16, height: 16, background: 'white' });
    markDirty(docId);
    await afterPaint();

    // Preparing the real multi-layer fixture is a long task. Require an observed entry before
    // measuring autosave so headless modes that advertise the API yet report nothing fail closed.
    tasks.push(...observer.takeRecords());
    const setupLongest = Math.max(0, ...tasks.map((task) => task.duration));
    const start = performance.now();
    try {
      await autosaveNow();
      const elapsed = performance.now() - start;
      await afterPaint();
      tasks.push(...observer.takeRecords());
      return {
        elapsed,
        setupLongest,
        longTasks: tasks
          .filter(
            (task) => task.startTime < start + elapsed && task.startTime + task.duration > start,
          )
          .map((task) => ({ start: task.startTime - start, duration: task.duration })),
        recovered: (await readRecoveryIndex()).some((entry) => entry.docId === docId),
      };
    } finally {
      observer.disconnect();
    }
  }, id);

  console.log(`[bench] 4K autosave idle responsiveness: ${JSON.stringify(result)}`);
  expect(
    result.setupLongest,
    'Long Tasks probe records actual 4K fixture preparation',
  ).toBeGreaterThanOrEqual(50);
  expect(result.recovered, 'autosave finished writing the recovery entry').toBe(true);
  expect(result.longTasks.filter(({ duration }) => duration > 50)).toEqual([]);
});
