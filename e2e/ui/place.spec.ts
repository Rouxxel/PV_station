import { expect, test, type Page } from '@playwright/test';

// File > Place through the browser fallback of the native bridge: dialogs are answered by
// `setDialogResponder` and files live in the in-memory virtual file system. The page imports
// the app's own modules from the Vite server, so the test and app share one store.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  codec: typeof import('../../src/io/imageCodec.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  layers: typeof import('../../src/state/actions/layers.ts');
  history: typeof import('../../src/state/actions/history.ts');
}

interface TestWindow {
  __m603: Modules & {
    /** Paths the next dialogs answer with, in order; `null` cancels. Empty queue cancels. */
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
}

const FIXTURE_PATH = '/virtual/pictures/placed-image.png';
const PROJECT_PATH = '/virtual/projects/embedded.pvs';
const IMAGE_WIDTH = 6;
const IMAGE_HEIGHT = 4;
const OFFSET_X = 7;
const OFFSET_Y = 4;

test.use({ viewport: { width: 1280, height: 800 } });

/** Distinct opaque pixels: pixel (x, y) is easy to tell from every neighbour. */
function fixturePixels(): number[] {
  const out: number[] = [];
  for (let y = 0; y < IMAGE_HEIGHT; y++) {
    for (let x = 0; x < IMAGE_WIDTH; x++) {
      out.push((x * 41 + y * 17) % 256, (x * 13 + y * 67) % 256, (x + y * 31) % 256, 255);
    }
  }
  return out;
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ path, width, height, pixels }) => {
      const load = async <T>(url: string) => (await import(url)) as T;
      const modules: Modules = {
        native: await load('/src/io/native.ts'),
        codec: await load('/src/io/imageCodec.ts'),
        store: await load('/src/state/store.ts'),
        documents: await load('/src/state/actions/documents.ts'),
        layers: await load('/src/state/actions/layers.ts'),
        history: await load('/src/state/actions/history.ts'),
      };
      const hooks: TestWindow['__m603'] = { ...modules, answers: [], requests: [] };
      (window as unknown as TestWindow).__m603 = hooks;
      modules.native.resetVirtualFileSystem();
      modules.native.setDialogResponder((request) => {
        hooks.requests.push(request);
        return hooks.answers.shift() ?? null;
      });
      const png = modules.codec.encodePng(new Uint8ClampedArray(pixels), width, height);
      await modules.native.writeFileAtomic(path, png);
    },
    {
      path: FIXTURE_PATH,
      width: IMAGE_WIDTH,
      height: IMAGE_HEIGHT,
      pixels: fixturePixels(),
    },
  );
});

const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });
const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const options = (page: Page) => page.locator('[data-slot="options"]');
const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m603.answers.push(answer);
  }, path);
}

async function dialogRequests(page: Page) {
  return page.evaluate(() => (window as unknown as TestWindow).__m603.requests);
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

/** Creates a clean document; when `baseActive` is true a second layer exists but the base is active. */
async function createDocument(page: Page, baseActive = false) {
  await page.evaluate((selectBase) => {
    const m = (window as unknown as TestWindow).__m603;
    const store = m.store.getAppStore();
    m.documents.newDocument({
      name: 'Poster',
      width: 20,
      height: 12,
      background: 'white',
    });
    if (!selectBase) return;
    m.layers.addLayer(store);
    const state = store.getState();
    const doc = state.documents[state.activeDocumentId!]!.doc;
    m.layers.selectLayer(doc.layers[0]!.id, store);
  }, baseActive);
  await expect(surface(page)).toBeVisible();
}

async function clickPlace(page: Page) {
  await topMenu(page, 'File').click();
  await page.locator('[data-item-id="file.place"]').click();
}

/** Runs File > Place on the fixture and waits for its transform session. */
async function placeFixture(page: Page) {
  await answerNextDialog(page, FIXTURE_PATH);
  await clickPlace(page);
  await expect(options(page)).toHaveAttribute('data-tool', 'transform');
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    await (window as unknown as TestWindow).__m603.history.historySettled();
  });
}

interface LayerSummary {
  id: string;
  name: string;
  width?: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
}

async function documentSummary(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m603.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId ?? '']!;
    return {
      activeLayerId: entry.doc.activeLayerId,
      dirty: entry.dirty,
      layers: entry.doc.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        ...(layer.kind === 'pixel'
          ? {
              width: layer.width,
              height: layer.height,
              offsetX: layer.offsetX,
              offsetY: layer.offsetY,
            }
          : {}),
      })) as LayerSummary[],
      selectedLayerIds: [...entry.doc.selectedLayerIds],
      tool: state.activeToolId,
      undoLabels: entry.history.undoLabels(),
      bufferCount: state.bufferStore.size,
    };
  });
}

async function layerPixels(page: Page, layerIndex: number): Promise<number[]> {
  return page.evaluate((index) => {
    const state = (window as unknown as TestWindow).__m603.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId ?? '']!;
    const layer = entry.doc.layers[index]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    return [...state.bufferStore.get(layer.buffer)!];
  }, layerIndex);
}

async function undo(page: Page) {
  await settled(page);
  await page.evaluate(async () => {
    const m = (window as unknown as TestWindow).__m603;
    m.history.undo();
    await m.history.historySettled();
  });
}

async function fileExists(page: Page, path: string) {
  return page.evaluate(async (p) => {
    try {
      await (window as unknown as TestWindow).__m603.native.readFile(p);
      return true;
    } catch {
      return false;
    }
  }, path);
}

test('the File menu lists Place…, enabled only with a document', async ({ page }) => {
  await topMenu(page, 'File').click();
  const place = page.locator('[data-item-id="file.place"]');
  await expect(place).toHaveText('Place…');
  await expect(place).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  await createDocument(page);
  await topMenu(page, 'File').click();
  await expect(place).not.toHaveAttribute('aria-disabled', 'true');
});

test('places the image above the active layer, centred at native size, with identical pixels', async ({
  page,
}) => {
  await createDocument(page, true);
  await placeFixture(page);

  expect(await dialogRequests(page)).toEqual([
    {
      kind: 'open',
      multiple: false,
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    },
  ]);
  const summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual([
    'Background',
    'placed-image',
    'Layer 1',
  ]);
  const placed = summary.layers[1]!;
  expect(placed).toMatchObject({
    width: IMAGE_WIDTH,
    height: IMAGE_HEIGHT,
    offsetX: OFFSET_X,
    offsetY: OFFSET_Y,
  });
  expect(summary.activeLayerId).toBe(placed.id);
  expect(summary.selectedLayerIds).toEqual([placed.id]);
  expect(await layerPixels(page, 1)).toEqual(fixturePixels());
  // Until the transform is committed, the insertion is still provisional.
  expect(summary.undoLabels).not.toContain('Place');
});

test('Escape during the transform removes the placed layer and records nothing', async ({
  page,
}) => {
  await createDocument(page, true);
  const before = await documentSummary(page);
  await placeFixture(page);
  await surface(page).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await expect(options(page)).toHaveAttribute('data-tool', 'move');

  const summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual(
    before.layers.map((layer) => layer.name),
  );
  expect(summary.activeLayerId).toBe(before.activeLayerId);
  expect(summary.selectedLayerIds).toEqual(before.selectedLayerIds);
  expect(summary.undoLabels).toEqual(before.undoLabels);
  expect(summary.dirty).toBe(before.dirty);
  expect(summary.bufferCount).toBe(before.bufferCount);
});

test('Enter on the identity placement commits Place and one undo restores the pre-place state', async ({
  page,
}) => {
  await createDocument(page);
  await placeFixture(page);
  await surface(page).focus();
  await page.keyboard.press('Enter');
  await settled(page);
  await expect(options(page)).toHaveAttribute('data-tool', 'move');

  let summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual(['Background', 'placed-image']);
  expect(summary.undoLabels).toEqual(['Place']);
  expect(summary.dirty).toBe(true);
  expect(await layerPixels(page, 1)).toEqual(fixturePixels());

  await undo(page);
  summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual(['Background']);
  expect(summary.undoLabels).toEqual([]);
  expect(summary.bufferCount).toBe(1);
});

test('a changed transform commits as Free Transform after Place, so undo steps back in order', async ({
  page,
}) => {
  await createDocument(page);
  await placeFixture(page);
  await surface(page).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await settled(page);

  let summary = await documentSummary(page);
  expect(summary.undoLabels).toEqual(['Place', 'Free Transform']);
  expect(summary.layers).toHaveLength(2);

  await undo(page);
  summary = await documentSummary(page);
  expect(summary.undoLabels).toEqual(['Place']);
  expect(summary.layers.map((layer) => layer.name)).toEqual(['Background', 'placed-image']);
  expect(await layerPixels(page, 1)).toEqual(fixturePixels());

  await undo(page);
  summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual(['Background']);
  expect(summary.undoLabels).toEqual([]);
});

test('the placed pixels are embedded: save, delete the source, reopen and they are intact', async ({
  page,
}) => {
  await createDocument(page);
  await placeFixture(page);
  await surface(page).focus();
  await page.keyboard.press('Enter');
  await settled(page);

  await answerNextDialog(page, PROJECT_PATH);
  await pressShortcut(page, 'Control+S');
  await expect.poll(() => fileExists(page, PROJECT_PATH)).toBe(true);
  await expect(saveCell(page)).toHaveText('SAVED');
  await page.evaluate(async (path) => {
    await (window as unknown as TestWindow).__m603.native.removeFile(path);
  }, FIXTURE_PATH);

  await pressShortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await answerNextDialog(page, PROJECT_PATH);
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);

  const summary = await documentSummary(page);
  expect(summary.layers.map((layer) => layer.name)).toEqual(['Background', 'placed-image']);
  expect(summary.layers[1]).toMatchObject({
    width: IMAGE_WIDTH,
    height: IMAGE_HEIGHT,
    offsetX: OFFSET_X,
    offsetY: OFFSET_Y,
  });
  expect(await layerPixels(page, 1)).toEqual(fixturePixels());
});

test('a cancelled place picker changes nothing', async ({ page }) => {
  await createDocument(page);
  const before = await documentSummary(page);
  await answerNextDialog(page, null);
  await clickPlace(page);
  await expect.poll(async () => (await dialogRequests(page)).length).toBe(1);
  expect(await documentSummary(page)).toEqual(before);
  await expect(options(page)).toHaveAttribute('data-tool', 'move');
});
