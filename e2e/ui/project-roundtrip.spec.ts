import { expect, test, type Page } from '@playwright/test';

// File > Save / Save As / Open for `.pvs` projects through the browser fallback of the native
// bridge: dialogs are answered by `setDialogResponder` and files live in the in-memory virtual
// file system. Layers are built through store actions because the layer UI does not exist yet.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  history: typeof import('../../src/state/actions/history.ts');
}

interface TestWindow {
  __m305: Modules & {
    /** Paths the next dialogs answer with, in order; `null` cancels. Empty queue cancels. */
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
}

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
      store: await load('/src/state/store.ts'),
      documents: await load('/src/state/actions/documents.ts'),
      history: await load('/src/state/actions/history.ts'),
    };
    const hooks: TestWindow['__m305'] = { ...modules, answers: [], requests: [] };
    (window as unknown as TestWindow).__m305 = hooks;
    modules.native.resetVirtualFileSystem();
    modules.native.setDialogResponder((request) => {
      hooks.requests.push(request);
      return hooks.answers.shift() ?? null;
    });
  });
});

const dialog = (page: Page) => page.getByRole('dialog');
const tabs = (page: Page) => page.getByRole('tab');
const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m305.answers.push(answer);
  }, path);
}

async function dialogRequests(page: Page) {
  return page.evaluate(() => (window as unknown as TestWindow).__m305.requests);
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

async function fileExists(page: Page, path: string) {
  return page.evaluate(async (p) => {
    try {
      await (window as unknown as TestWindow).__m305.native.readFile(p);
      return true;
    } catch {
      return false;
    }
  }, path);
}

async function fileBytes(page: Page, path: string) {
  return page.evaluate(async (p) => {
    const bytes = await (window as unknown as TestWindow).__m305.native.readFile(p);
    return Array.from(bytes);
  }, path);
}

/**
 * Creates `name` (white 24×16) and, through one undoable commit, adds a second pixel layer with
 * a mask, offset, 60 % opacity and Screen blend, a hidden Multiply layer and a guide. The new
 * document is active and dirty.
 */
async function createLayeredDocument(page: Page, name: string) {
  await page.evaluate((docName) => {
    const m = (window as unknown as TestWindow).__m305;
    const state = () => m.store.getAppStore().getState();
    m.documents.newDocument({ name: docName, width: 24, height: 16, background: 'white' });
    const { doc } = state().documents[state().activeDocumentId!]!;
    const base = doc.layers[0]!;
    if (base.kind !== 'pixel') throw new Error('expected a pixel layer');

    const stamp = `${docName}-${Date.now()}`;
    const glow = new Uint8ClampedArray(10 * 6 * 4);
    for (let i = 0; i < glow.length; i += 4) {
      glow.set(
        [(i * 7) % 256, (i * 13) % 256, (i * 29) % 256, [0, 1, 127, 128, 254, 255][i % 6]!],
        i,
      );
    }
    const shade = new Uint8ClampedArray(24 * 16 * 4);
    for (let i = 0; i < shade.length; i += 4) shade.set([i % 251, 40, 200, 200], i);
    const mask = new Uint8Array(24 * 16);
    for (let i = 0; i < mask.length; i++) mask[i] = (i * 3) % 256;
    // Background pixels with a distinct colour so the base layer is not trivially white.
    const background = new Uint8ClampedArray(24 * 16 * 4);
    for (let i = 0; i < background.length; i += 4) background.set([255, i % 256, 3, 255], i);

    const ids = {
      glow: `${stamp}-glow`,
      glowBuf: `${stamp}-glow-buf`,
      mask: `${stamp}-mask`,
      shade: `${stamp}-shade`,
      shadeBuf: `${stamp}-shade-buf`,
      bgBuf: `${stamp}-bg-buf`,
    };
    const buffers = state().bufferStore;
    buffers.set(ids.glowBuf, glow);
    buffers.set(ids.mask, mask);
    buffers.set(ids.shadeBuf, shade);
    buffers.set(ids.bgBuf, background);
    buffers.delete(base.buffer);

    m.history.commit({
      label: 'Build test layers',
      bytes: 0,
      apply: (d) => ({
        ...d,
        layers: [
          { ...base, buffer: ids.bgBuf },
          {
            ...base,
            id: ids.glow,
            name: 'Glow',
            buffer: ids.glowBuf,
            width: 10,
            height: 6,
            offsetX: 3,
            offsetY: -2,
            opacity: 0.6,
            blendMode: 'screen',
            mask: { buffer: ids.mask, enabled: true },
          },
          {
            ...base,
            id: ids.shade,
            name: 'Shade',
            buffer: ids.shadeBuf,
            visible: false,
            locked: true,
            blendMode: 'multiply',
          },
        ],
        activeLayerId: ids.glow,
        selectedLayerIds: [ids.glow, ids.shade],
        guides: [{ id: `${stamp}-guide`, axis: 'x', position: 7.5 }],
        selection: {
          width: 24,
          height: 16,
          alpha: new Uint8Array(24 * 16).fill(255),
          bounds: { x: 0, y: 0, width: 24, height: 16 },
        },
      }),
      revert: (d) => d,
    });
  }, name);
}

/** Store snapshot of the active document: tree without selection, buffers as plain arrays. */
async function activeSnapshot(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m305;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    if (id === null) return null;
    const entry = state.documents[id]!;
    // Selections are never saved: compare everything else (JSON drops the `undefined`).
    const doc = { ...entry.doc, selection: undefined };
    const buffers: Record<string, number[]> = {};
    const kinds: Record<string, string> = {};
    const visit = (layers: typeof doc.layers) => {
      for (const layer of layers) {
        const refs = [layer.kind === 'pixel' ? layer.buffer : null, layer.mask?.buffer ?? null];
        for (const ref of refs) {
          if (ref === null) continue;
          const pixels = state.bufferStore.get(ref)!;
          buffers[ref] = Array.from(pixels);
          kinds[ref] = pixels.constructor.name;
        }
        if (layer.kind === 'group') visit(layer.children);
      }
    };
    visit(doc.layers);
    return {
      doc: JSON.parse(JSON.stringify(doc)) as unknown,
      buffers,
      kinds,
      dirty: entry.dirty,
      filePath: entry.filePath,
      tabs: state.documentOrder.length,
    };
  });
}

async function storeSummary(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m305.store.getAppStore().getState();
    return {
      order: [...state.documentOrder],
      active: state.activeDocumentId,
      buffers: state.bufferStore.size,
    };
  });
}

test('save, close and reopen restores an identical document at a long Unicode path', async ({
  page,
}) => {
  const folder = ['\\\\?\\C:\\写真 100%', ...Array(5).fill('長いフォルダー'.repeat(8))].join('\\');
  const name = '編集 画像';
  const picked = folder + '\\' + name;
  const path = picked + '.pvs';
  expect(path.length).toBeGreaterThan(260);
  await createLayeredDocument(page, 'Poster');
  await expect(tabs(page).first()).toHaveAccessibleName('Poster*');
  await expect(saveCell(page)).toHaveText('UNSAVED');
  const before = await activeSnapshot(page);

  // Save on an untitled document opens Save As with a `.pvs` default.
  await answerNextDialog(page, picked);
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  await expect(tabs(page).first()).toHaveAccessibleName(name);
  expect(await dialogRequests(page)).toEqual([
    {
      kind: 'save',
      defaultPath: 'Poster.pvs',
      filters: [{ name: 'PV Station project', extensions: ['pvs'] }],
    },
  ]);
  const saved = await activeSnapshot(page);
  expect(saved?.filePath).toBe(path);
  expect(saved?.dirty).toBe(false);

  // Clean, so Ctrl+W closes at once.
  await pressShortcut(page, 'Control+W');
  await expect(tabs(page)).toHaveCount(0);
  expect((await storeSummary(page)).buffers).toBe(0);

  await answerNextDialog(page, path);
  await pressShortcut(page, 'Control+O');
  await expect(tabs(page)).toHaveCount(1);
  await expect(tabs(page).first()).toHaveAccessibleName(name);
  await expect(saveCell(page)).toHaveText('SAVED');
  const after = await activeSnapshot(page);

  expect(after?.filePath).toBe(path);
  expect(after?.dirty).toBe(false);
  expect(after?.doc).toEqual({ ...(before!.doc as object), name });
  expect(after?.kinds).toEqual(before?.kinds);
  const mismatched = Object.keys(before!.buffers).filter(
    (ref) => JSON.stringify(after!.buffers[ref]) !== JSON.stringify(before!.buffers[ref]),
  );
  expect(mismatched).toEqual([]);
  expect(Object.keys(after!.buffers).sort()).toEqual(Object.keys(before!.buffers).sort());
});

test('Save writes over the project file without asking; Save As asks again', async ({ page }) => {
  await createLayeredDocument(page, 'Draft');
  await answerNextDialog(page, '/virtual/draft.pvs');
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  const first = await fileBytes(page, '/virtual/draft.pvs');

  // An edit makes it dirty; Save writes the same path again with no dialog.
  await page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m305;
    m.history.commit({
      label: 'Rename',
      bytes: 0,
      apply: (d) => ({
        ...d,
        layers: d.layers.map((l, i) => (i === 0 ? { ...l, name: 'Base' } : l)),
      }),
      revert: (d) => d,
    });
  });
  await expect(saveCell(page)).toHaveText('UNSAVED');
  await expect(tabs(page).first()).toHaveAccessibleName('draft*');
  const requestsBefore = (await dialogRequests(page)).length;
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  await expect(tabs(page).first()).toHaveAccessibleName('draft');
  expect((await dialogRequests(page)).length).toBe(requestsBefore);
  expect(await fileBytes(page, '/virtual/draft.pvs')).not.toEqual(first);

  // Save As always asks and moves the document to the new file.
  await answerNextDialog(page, '/virtual/copy.pvs');
  await pressShortcut(page, 'Control+Shift+S');
  await expect(tabs(page).first()).toHaveAccessibleName('copy');
  expect((await dialogRequests(page)).at(-1)).toMatchObject({
    kind: 'save',
    defaultPath: 'draft.pvs',
  });
  expect(await fileExists(page, '/virtual/copy.pvs')).toBe(true);
  expect((await activeSnapshot(page))?.filePath).toBe('/virtual/copy.pvs');
});

test("the close prompt's Save saves, then closes", async ({ page }) => {
  await createLayeredDocument(page, 'Keep');
  await createLayeredDocument(page, 'Scratch');
  await expect(tabs(page)).toHaveCount(2);

  // Cancelling the Save As dialog keeps the document open and dirty.
  await page.getByRole('button', { name: 'Close Scratch' }).click();
  await expect(dialog(page).getByRole('heading')).toHaveText('SAVE CHANGES TO "Scratch"?');
  await answerNextDialog(page, null);
  await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(page).nth(1)).toHaveAccessibleName('Scratch*');

  // Saving closes it.
  await page.getByRole('button', { name: 'Close Scratch' }).click();
  await answerNextDialog(page, '/virtual/scratch.pvs');
  await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(tabs(page)).toHaveCount(1);
  await expect(tabs(page).first()).toHaveAccessibleName('Keep*');
  expect(await fileExists(page, '/virtual/scratch.pvs')).toBe(true);
});

test('a failed save keeps the document dirty and shows an error', async ({ page }) => {
  const path = '/virtual/写真/編集 画像.pvs';
  const original = [0, 1, 255, 2];
  await createLayeredDocument(page, 'Stuck');
  // A directory at the destination triggers the browser fallback's write error.
  await page.evaluate(
    async ({ path, original }) => {
      const m = (window as unknown as TestWindow).__m305;
      await m.native.writeFileAtomic(path + '/inner.txt', new Uint8Array(original));
    },
    { path, original },
  );
  await answerNextDialog(page, path);
  await pressShortcut(page, 'Control+S');
  await expect(dialog(page).getByRole('heading')).toHaveText('CANNOT SAVE "編集 画像.pvs"');
  await expect(dialog(page)).toContainText('Access to the file was denied.');
  await dialog(page).getByRole('button', { name: 'OK' }).click();
  await expect(saveCell(page)).toHaveText('UNSAVED');
  await expect(tabs(page).first()).toHaveAccessibleName('Stuck*');
  expect((await activeSnapshot(page))?.filePath).toBeNull();
  expect(await fileBytes(page, path + '/inner.txt')).toEqual(original);
});

test('reopening an open project activates its tab', async ({ page }) => {
  await createLayeredDocument(page, 'Shared');
  await answerNextDialog(page, '/virtual/shared.pvs');
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  await createLayeredDocument(page, 'Second');
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  const before = await storeSummary(page);

  await answerNextDialog(page, '/virtual/shared.pvs');
  await pressShortcut(page, 'Control+O');
  await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
  const after = await storeSummary(page);
  expect(after.order).toEqual(before.order);
  expect(after.buffers).toBe(before.buffers);
  expect(after.active).toBe(before.order[0]);
});

test('a damaged project shows an error and changes nothing', async ({ page }) => {
  await createLayeredDocument(page, 'Existing');
  await page.evaluate(async () => {
    const m = (window as unknown as TestWindow).__m305;
    await m.native.writeFileAtomic('/virtual/broken.pvs', new Uint8Array([80, 75, 3, 4, 9, 9]));
  });
  const before = await storeSummary(page);

  await answerNextDialog(page, '/virtual/broken.pvs');
  await pressShortcut(page, 'Control+O');
  await expect(dialog(page).getByRole('heading')).toHaveText('CANNOT OPEN "broken.pvs"');
  await expect(dialog(page)).toContainText('FILE IS DAMAGED');
  await dialog(page).getByRole('button', { name: 'OK' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await storeSummary(page)).toEqual(before);
  await expect(tabs(page)).toHaveCount(1);
  await expect(tabs(page).first()).toHaveAccessibleName('Existing*');
});
