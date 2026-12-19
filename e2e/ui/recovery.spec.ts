import { expect, test, type Page } from '@playwright/test';

// Autosave and crash recovery through the browser fallback of the native bridge. The in-memory
// file system does not survive a page reload, so a crash is simulated in place: the recovery copy
// written by autosave is kept aside, the document disappears, the copy is put back and the
// startup recovery check runs again.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  autosave: typeof import('../../src/io/autosave.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
}

interface TestWindow {
  __m306: Modules;
}

const RECOVERY = '/virtual/app-data/recovery';

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const load = async <T>(url: string) => (await import(url)) as T;
    const modules: Modules = {
      native: await load('/src/io/native.ts'),
      autosave: await load('/src/io/autosave.ts'),
      store: await load('/src/state/store.ts'),
      documents: await load('/src/state/actions/documents.ts'),
    };
    (window as unknown as TestWindow).__m306 = modules;
    modules.native.resetVirtualFileSystem();
  });
});

const dialog = (page: Page) => page.getByRole('dialog');

/** Opens a document, paints its layer and autosaves it; returns the id and the painted bytes. */
async function editAndAutosave(page: Page, name: string) {
  return page.evaluate(async (docName) => {
    const { autosave, store, documents } = (window as unknown as TestWindow).__m306;
    const app = store.getAppStore();
    const id = documents.newDocument({ name: docName, width: 6, height: 4, background: 'white' });
    const layer = app.getState().documents[id]!.doc.layers[0]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    const pixels = new Uint8ClampedArray(6 * 4 * 4);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 53 + 7) % 256;
    app.getState().bufferStore.set(layer.buffer, pixels);
    documents.markDirty(id);
    await autosave.autosaveNow();
    return { id, pixels: Array.from(pixels) };
  }, name);
}

/** Simulated crash: keeps the recovery files, loses the open document, puts the files back. */
async function crash(page: Page, id: string) {
  await page.evaluate(async (docId) => {
    const { native, autosave, documents } = (window as unknown as TestWindow).__m306;
    const paths = [
      `/virtual/app-data/recovery/${docId}.pvs`,
      '/virtual/app-data/recovery/index.json',
    ];
    const kept = await Promise.all(paths.map((path) => native.readFile(path)));
    documents.closeDocument(docId);
    await autosave.flushAutosave();
    await Promise.all(paths.map((path, i) => native.writeFileAtomic(path, kept[i]!)));
  }, id);
}

test('autosaved documents are offered after a crash and restore as unsaved', async ({ page }) => {
  const { id, pixels } = await editAndAutosave(page, 'Poster');
  await expect
    .poll(() =>
      page.evaluate(async () => {
        // Autosave starts once the startup recovery check has finished.
        const { autosave } = (window as unknown as TestWindow).__m306;
        await autosave.autosaveNow();
        return (await autosave.readRecoveryIndex()).map((entry) => entry.name);
      }),
    )
    .toEqual(['Poster']);
  await crash(page, id);
  await expect(page.getByRole('tab')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as TestWindow).__m306.autosave.checkRecovery());
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('heading')).toHaveText('Recover documents');
  const item = dialog(page).getByTestId('recovery-item');
  await expect(item).toHaveCount(1);
  await expect(item.getByTestId('recovery-name')).toHaveText('Poster');
  await expect(item).toContainText('NOT SAVED //');
  await page.screenshot({ path: test.info().outputPath('recovery-dialog.png') });

  await dialog(page).getByRole('button', { name: 'Restore Poster' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(page.getByRole('tab')).toContainText('Poster');

  const restored = await page.evaluate(async () => {
    const { store, native } = (window as unknown as TestWindow).__m306;
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = entry.doc.layers[0]!;
    const buffer = layer.kind === 'pixel' ? state.bufferStore.get(layer.buffer) : undefined;
    const names = await native.listDir('/virtual/app-data/recovery').catch(() => []);
    return {
      dirty: entry.dirty,
      filePath: entry.filePath,
      pixels: buffer ? Array.from(buffer) : null,
      names,
    };
  });
  expect(restored.dirty).toBe(true);
  expect(restored.filePath).toBeNull();
  expect(restored.pixels).toEqual(pixels);
  expect(restored.names).not.toContain(`${id}.pvs`);
});

test('a damaged copy can only be discarded', async ({ page }) => {
  await page.evaluate(async (folder) => {
    const { native, autosave } = (window as unknown as TestWindow).__m306;
    const encode = (text: string) => new TextEncoder().encode(text);
    await native.writeFileAtomic(`${folder}/broken.pvs`, encode('not a project'));
    const index = [
      {
        docId: 'broken',
        name: 'Broken',
        originalPath: 'C:\\Art\\Broken.pvs',
        savedAt: new Date().toISOString(),
      },
    ];
    await native.writeFileAtomic(`${folder}/index.json`, encode(JSON.stringify(index)));
    await autosave.checkRecovery();
  }, RECOVERY);

  const item = dialog(page).getByTestId('recovery-item');
  await expect(item).toContainText('DAMAGED');
  await expect(item).toContainText('Broken.pvs //');
  await expect(item.getByRole('button', { name: 'Restore Broken' })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: 'Restore All' })).toBeDisabled();

  await item.getByRole('button', { name: 'Discard Broken' }).click();
  await expect(dialog(page)).toHaveCount(0);
  const left = await page.evaluate(
    (folder) => (window as unknown as TestWindow).__m306.native.listDir(folder),
    RECOVERY,
  );
  expect(left).toEqual(['index.json']);
});
