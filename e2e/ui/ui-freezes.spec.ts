import { expect, test } from '@playwright/test';

test('autosave keeps the editor responsive during idle, menu opening and tool switching', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();

  const reports = await page.evaluate(async () => {
    const load = async <T>(path: string) => (await import(path)) as T;
    const { newDocumentFromPixels, newDocument, markDirty, closeDocument } = await load<
      typeof import('../../src/state/actions/documents')
    >('/src/state/actions/documents.ts');
    const { autosaveNow, readRecoveryIndex } =
      await load<typeof import('../../src/io/autosave')>('/src/io/autosave.ts');

    // A dirty tab remains eligible for recovery while the user interacts with a different tab.
    // Keep the visible canvas small so GPU warm-up is outside the autosave measurement.
    const width = 3840;
    const height = 2160;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const pixel = offset / 4;
      pixels[offset] = (pixel % width) / 16;
      pixels[offset + 1] = Math.floor(pixel / width) / 16;
      pixels[offset + 2] = pixel % 256;
      pixels[offset + 3] = 255;
    }

    const scenarios = [
      { name: 'idle', selector: null },
      { name: 'menu open', selector: '[data-menu-index="1"]' },
      { name: 'tool switch', selector: 'button[data-tool="brush"]' },
    ];
    const reports = [];
    for (const { name, selector } of scenarios) {
      const id = newDocumentFromPixels({ name: '4K recovery candidate', width, height, pixels });
      const editor = newDocument({
        name: 'Active editor',
        width: 16,
        height: 16,
        background: 'white',
      });
      markDirty(id);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );

      const tasks: PerformanceEntry[] = [];
      const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries()));
      observer.observe({ entryTypes: ['longtask'] });
      const start = performance.now();
      let finished = false;
      const autosave = autosaveNow().then(() => {
        finished = true;
      });
      const input = await new Promise<{ delay: number; whileSaving: boolean }>((resolve) => {
        setTimeout(() => {
          const delay = performance.now() - start;
          if (selector) {
            const button = document.querySelector<HTMLElement>(selector);
            if (!button) throw new Error(`Missing control for ${name}`);
            button.click();
          }
          resolve({ delay, whileSaving: !finished });
        }, 0);
      });
      await autosave;
      const end = performance.now();
      // Let Chromium deliver the long-task entry for the final recovery write.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      tasks.push(...observer.takeRecords());
      observer.disconnect();
      reports.push({
        name,
        ...input,
        elapsed: end - start,
        longestTask: Math.max(
          0,
          ...tasks
            .filter((task) => task.startTime < end && task.startTime + task.duration > start)
            .map((task) => task.duration),
        ),
        saved: (await readRecoveryIndex()).some((entry) => entry.docId === id),
        reacted:
          name === 'idle' ||
          document
            .querySelector(selector!)
            ?.getAttribute(name === 'menu open' ? 'aria-expanded' : 'aria-pressed') === 'true',
      });

      if (name === 'menu open') {
        document.querySelector<HTMLElement>(selector!)?.click();
      }
      closeDocument(editor);
      closeDocument(id);
    }
    return reports;
  });
  console.log(JSON.stringify(reports));
  for (const report of reports) {
    // The dedicated headed benchmark checks the 50 ms budget on a quiet reference machine.
    // Allow for scheduling jitter when the end-to-end suite runs concurrently in CI.
    expect(report.delay, JSON.stringify(report)).toBeLessThan(250);
    expect(report.reacted, JSON.stringify(report)).toBe(true);
    expect(report.saved, JSON.stringify(report)).toBe(true);
    expect(report.whileSaving, JSON.stringify(report)).toBe(true);
  }
});
