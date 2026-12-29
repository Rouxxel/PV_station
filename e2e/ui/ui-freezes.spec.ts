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

test('large history snapshots survive a worker failure and restore in request order', async ({
  page,
}) => {
  let workerAttempted = false;
  await page.route('**/src/state/history.worker.ts*', (route) => {
    workerAttempted = true;
    return route.abort();
  });
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();

  const result = await page.evaluate(async () => {
    const load = async <T>(path: string) => (await import(path)) as T;
    const { createAppStore } =
      await load<typeof import('../../src/state/store')>('/src/state/store.ts');
    const { newDocumentFromPixels } = await load<
      typeof import('../../src/state/actions/documents')
    >('/src/state/actions/documents.ts');
    const { commitPixelCommand, historySettled, undo, redo } = await load<
      typeof import('../../src/state/actions/history')
    >('/src/state/actions/history.ts');
    const store = createAppStore();
    const width = 1024;
    const height = 1024;
    const before = new Uint8ClampedArray(width * height * 4);
    for (let offset = 0; offset < before.length; offset++) before[offset] = (offset * 17) & 0xff;
    const after = before.map((value) => 255 - value);
    const id = newDocumentFromPixels(
      { name: 'History fixture', width, height, pixels: before },
      store,
    );
    const entry = store.getState().documents[id]!;
    const layer = entry.doc.layers[0];
    if (!layer || layer.kind !== 'pixel') throw new Error('Missing fixture layer');
    const bufferId = layer.buffer;
    const samePixels = (expected: Uint8ClampedArray) => {
      const actual = store.getState().bufferStore.get(bufferId);
      return (
        actual?.length === expected.length &&
        actual.every((value, offset) => value === expected[offset])
      );
    };
    const commit = commitPixelCommand(
      { label: 'Change pixels', bufferId, rect: { x: 0, y: 0, width, height }, before, after },
      store,
    );
    const queuedUndo = undo(store);
    const queuedRedo = redo(store);
    await commit;
    await historySettled();
    const redone = samePixels(after) && entry.history.undoCount === 1;
    const requestedUndo = undo(store);
    await historySettled();
    return {
      queuedUndo,
      queuedRedo,
      redone,
      requestedUndo,
      restored: samePixels(before) && entry.history.redoCount === 1,
    };
  });
  expect(workerAttempted, 'history worker was exercised before the fallback').toBe(true);
  expect(result).toEqual({
    queuedUndo: true,
    queuedRedo: true,
    redone: true,
    requestedUndo: true,
    restored: true,
  });
});

test('large selection and transform jobs apply exact pixels through the worker paths', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();

  const result = await page.evaluate(async () => {
    const load = async <T>(path: string) => (await import(path)) as T;
    const { createAppStore } =
      await load<typeof import('../../src/state/store')>('/src/state/store.ts');
    const { newDocumentFromPixels } = await load<
      typeof import('../../src/state/actions/documents')
    >('/src/state/actions/documents.ts');
    const { applyRasterSelection, deselect } = await load<
      typeof import('../../src/state/actions/selection')
    >('/src/state/actions/selection.ts');
    const { rasterizeEllipse } = await load<typeof import('../../src/core/selection/rasterize')>(
      '/src/core/selection/rasterize.ts',
    );
    const { beginTransform, commitTransform, flipTransform } = await load<
      typeof import('../../src/state/actions/transform')
    >('/src/state/actions/transform.ts');
    const { historySettled, undo } = await load<typeof import('../../src/state/actions/history')>(
      '/src/state/actions/history.ts',
    );
    const store = createAppStore();
    const width = 512;
    const height = 384;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const x = i % width;
      pixels.set([x & 255, x >> 8, i % 127, 255], i * 4);
    }
    const id = newDocumentFromPixels({ name: 'Work in background', width, height, pixels }, store);
    const rect = { x: 0, y: 0, width, height };
    const alpha = await new Promise<Uint8Array>((resolve) => {
      const unsubscribe = store.subscribe((state) => {
        const selection = state.documents[id]?.doc.selection;
        if (selection) {
          unsubscribe();
          resolve(selection.alpha);
        }
      });
      applyRasterSelection({ kind: 'ellipse', rect, antiAlias: true }, 'new', 0, 'Ellipse', store);
    });
    const expected = rasterizeEllipse(width, height, rect, { antiAlias: true });
    const selected = alpha.every((value, i) => value === expected[i]);
    deselect(store);

    const layer = store.getState().documents[id]?.doc.layers[0];
    if (!layer || layer.kind !== 'pixel') throw new Error('Missing fixture layer');
    const started = await beginTransform(store);
    flipTransform('horizontal');
    const committed = await commitTransform();
    const transformed = store.getState().bufferStore.get(layer.buffer);
    const flipped = transformed?.every((value, i) => {
      const pixel = i >>> 2;
      const row = Math.floor(pixel / width);
      const x = pixel % width;
      return value === pixels[(row * width + width - x - 1) * 4 + (i % 4)];
    });
    const requestedUndo = undo(store);
    await historySettled();
    const restored = store.getState().bufferStore.get(layer.buffer);
    return {
      selected,
      started,
      committed,
      flipped,
      requestedUndo,
      undoRestoredPixels: restored?.every((value, index) => value === pixels[index]),
    };
  });
  expect(result).toEqual({
    selected: true,
    started: true,
    committed: true,
    flipped: true,
    requestedUndo: true,
    undoRestoredPixels: true,
  });
});
