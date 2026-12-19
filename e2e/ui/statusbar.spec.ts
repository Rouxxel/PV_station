import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 } });

// The page imports the app's own action modules from the dev server, which yields the same
// module instances (and store) the app renders from, so no test hook is needed.
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');

const cell = (page: Page, name: string) =>
  page.locator(`[data-slot="status"] [data-cell="${name}"]`);

/** Opens a document through the same store module instance the app renders from. */
async function openDocument(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    return documents.newDocument({ width: 3840, height: 2160, ppi: 300, background: 'white' });
  });
}

/** Commits a no-op undoable command to the active document. */
async function commitStep(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    history.commit({ label: 'Test step', apply: (doc) => doc, revert: (doc) => doc, bytes: 0 });
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-slot="status"]')).toBeVisible();
});

test('shows NO DOCUMENT and hides document cells when nothing is open', async ({ page }) => {
  await expect(cell(page, 'document')).toHaveText('NO DOCUMENT');
  await expect(cell(page, 'zoom')).toHaveText('—');
  await expect(cell(page, 'gpu')).toHaveText(/^GPU: (WEBGL2( · 8-BIT FALLBACK)?|NONE)$/);
  for (const name of ['size', 'ppi', 'color-mode', 'history', 'save']) {
    await expect(cell(page, name)).toHaveCount(0);
  }
});

test('reflects a store-injected document', async ({ page }) => {
  await openDocument(page);
  await expect(cell(page, 'document')).toHaveCount(0);
  // A 3840 × 2160 document does not fit the window, so it opens fitted (below 100 %).
  await expect(cell(page, 'zoom')).toHaveText(/^\d{1,2}(\.\d{1,2})?\u2009%$/);
  await expect(cell(page, 'size')).toHaveText('3840 × 2160\u2009PX');
  await expect(cell(page, 'ppi')).toHaveText('300\u2009PPI');
  await expect(cell(page, 'color-mode')).toHaveText('8-BIT SRGB');
  await expect(cell(page, 'history')).toHaveText('HISTORY 00/50');
  await expect(cell(page, 'save')).toHaveText('SAVED');
  await expect(cell(page, 'save').locator('.led')).toHaveAttribute('data-color', 'ok');
});

test('LED and history follow commits, markClean and undo', async ({ page }) => {
  const id = await openDocument(page);
  const led = cell(page, 'save').locator('.led');

  await commitStep(page);
  await expect(cell(page, 'save')).toHaveText('UNSAVED');
  await expect(led).toHaveAttribute('data-color', 'warn');
  await expect(cell(page, 'history')).toHaveText('HISTORY 01/50');

  await commitStep(page);
  await expect(cell(page, 'history')).toHaveText('HISTORY 02/50');

  await page.evaluate(async (docId) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    documents.markClean(docId);
  }, id);
  await expect(cell(page, 'save')).toHaveText('SAVED');
  await expect(led).toHaveAttribute('data-color', 'ok');

  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    history.undo();
  });
  await expect(cell(page, 'history')).toHaveText('HISTORY 01/50');
  await expect(cell(page, 'save')).toHaveText('UNSAVED');
});

test('history display is capped at 50', async ({ page }) => {
  await openDocument(page);
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    for (let i = 0; i < 55; i += 1) {
      history.commit({ label: 'Step', apply: (doc) => doc, revert: (doc) => doc, bytes: 0 });
    }
  });
  await expect(cell(page, 'history')).toHaveText('HISTORY 50/50');
});

test('cells are mono label type separated by 1px hairline seams', async ({ page }) => {
  await openDocument(page);
  const style = await cell(page, 'size').evaluate((element) => {
    const computed = getComputedStyle(element);
    return {
      family: computed.fontFamily,
      size: computed.fontSize,
      seam: computed.borderLeftWidth,
      height: element.getBoundingClientRect().height,
    };
  });
  expect(style.family.replace(/["']/g, '').startsWith('JetBrains Mono')).toBe(true);
  expect(style.size).toBe('10px');
  expect(style.seam).toBe('1px');
  expect(style.height).toBe(22);
});
