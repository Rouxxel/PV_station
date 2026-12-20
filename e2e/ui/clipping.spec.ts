import { expect, test, type Page } from '@playwright/test';

// Clipping-mask commands, row treatment and the Photoshop Alt-click boundary gesture. Pixel
// assertions go through the CPU reference compositor, the same oracle the GPU compositor uses.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  store: typeof import('../../src/state/store.ts');
};

interface TestWindow {
  __clippingTest: Modules;
}

test.use({ viewport: { width: 1280, height: 800 } });

// Exposure +1 doubles the 64-grey layers. Unclipped, the adjustment affects both document
// pixels; clipped to the one-pixel base, only the left pixel is inside the chain.
const FULL_EFFECT = [128, 128, 128, 255, 128, 128, 128, 255];
const CLIPPED_EFFECT = [128, 128, 128, 255, 64, 64, 64, 255];

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const load = async <T>(url: string) => (await import(url)) as T;
    const modules: Modules = {
      documents: await load('/src/state/actions/documents.ts'),
      store: await load('/src/state/store.ts'),
    };
    (window as unknown as TestWindow).__clippingTest = modules;

    const outsidePixels = new Uint8ClampedArray([64, 64, 64, 255, 64, 64, 64, 255]);
    const basePixels = new Uint8ClampedArray([64, 64, 64, 255]);
    const buffers = new Map<string, Uint8ClampedArray>([
      ['outside-pixels', outsidePixels],
      ['base-pixels', basePixels],
    ]);

    modules.documents.openLoadedDocument({
      doc: {
        id: 'clipping-doc',
        name: 'Clipping',
        width: 2,
        height: 1,
        ppi: 72,
        layers: [
          {
            id: 'outside',
            kind: 'pixel',
            name: 'Outside',
            visible: true,
            locked: false,
            opacity: 1,
            mask: null,
            clipped: false,
            blendMode: 'normal',
            buffer: 'outside-pixels',
            width: 2,
            height: 1,
            offsetX: 0,
            offsetY: 0,
          },
          {
            id: 'base',
            kind: 'pixel',
            name: 'Base',
            visible: true,
            locked: false,
            opacity: 1,
            mask: null,
            clipped: false,
            blendMode: 'normal',
            buffer: 'base-pixels',
            width: 1,
            height: 1,
            offsetX: 0,
            offsetY: 0,
          },
          {
            id: 'adjust',
            kind: 'adjustment',
            name: 'Exposure',
            visible: true,
            locked: false,
            opacity: 1,
            mask: null,
            clipped: false,
            blendMode: 'normal',
            adjustment: {
              type: 'exposure',
              params: { exposure: 1, offset: 0, gamma: 1 },
            },
          },
          {
            id: 'group',
            kind: 'group',
            name: 'Group 1',
            visible: true,
            locked: false,
            opacity: 1,
            mask: null,
            clipped: false,
            blendMode: 'pass-through',
            children: [],
            collapsed: false,
          },
        ],
        activeLayerId: 'adjust',
        selectedLayerIds: ['adjust'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      },
      buffers,
      name: 'Clipping',
      filePath: '/virtual/clipping.pvs',
    });
  });
  await expect(rows(page)).toHaveCount(4);
});

const panel = (page: Page) => page.locator('[data-slot="layers"]');
const rows = (page: Page) => panel(page).getByRole('option');
const row = (page: Page, id: string) => panel(page).locator(`[data-layer-id="${id}"]`);
const rowName = (page: Page, id: string) => row(page, id).locator('.layer-row__name');
const layerMenu = (page: Page) => page.getByRole('menu', { name: 'Layer' });

interface ActiveInfo {
  active: string | null;
  undo: string[];
  clipped: Record<string, boolean>;
}

/** Active layer, undo labels and the root layers' clipped flags. */
async function activeInfo(page: Page): Promise<ActiveInfo> {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__clippingTest;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      active: entry.doc.activeLayerId,
      undo: entry.history.undoLabels(),
      clipped: Object.fromEntries(
        entry.doc.layers.map((layer) => [layer.id, layer.clipped] as const),
      ),
    };
  });
}

/** Straight RGBA8 composite of the active document from the CPU reference. */
async function compositeActive(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const reference = (await import(
      '/src/core/compositing/reference.ts' as string
    )) as typeof import('../../src/core/compositing/reference.ts');
    const m = (window as unknown as TestWindow).__clippingTest;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return Array.from(reference.compositeDocument(entry.doc, state.bufferStore).toStraightRgba8());
  });
}

async function openLayerMenu(page: Page) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Layer', exact: true }).click();
  return layerMenu(page);
}

test('clipping an adjustment limits it to its base; release and undo restore it', async ({
  page,
}, testInfo) => {
  expect(await compositeActive(page)).toEqual(FULL_EFFECT);

  const menu = await openLayerMenu(page);
  const create = menu.getByRole('menuitem', { name: /^Create Clipping Mask/ });
  await expect(create).not.toHaveAttribute('aria-disabled', 'true');
  await expect(create).toContainText('Ctrl+Alt+G');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+Alt+g');
  await expect(row(page, 'adjust')).toHaveAttribute('data-clipped', '');
  await expect(row(page, 'adjust').locator('.layer-row__clip-slot')).toBeVisible();
  await expect(row(page, 'adjust').locator('.layer-row__indent')).toHaveCSS('width', '12px');
  expect((await activeInfo(page)).undo).toEqual(['Create Clipping Mask']);
  expect(await compositeActive(page)).toEqual(CLIPPED_EFFECT);

  await panel(page).screenshot({ path: testInfo.outputPath('clipping-chain-panel.png') });

  const afterClip = await openLayerMenu(page);
  const release = afterClip.getByRole('menuitem', { name: /^Release Clipping Mask/ });
  await expect(release).not.toHaveAttribute('aria-disabled', 'true');
  await expect(release).toContainText('Ctrl+Alt+G');
  await release.click();

  await expect(row(page, 'adjust')).not.toHaveAttribute('data-clipped', '');
  expect((await activeInfo(page)).undo).toEqual(['Create Clipping Mask', 'Release Clipping Mask']);
  expect(await compositeActive(page)).toEqual(FULL_EFFECT);

  await page.keyboard.press('Control+z');
  expect((await activeInfo(page)).clipped['adjust']).toBe(true);
  expect(await compositeActive(page)).toEqual(CLIPPED_EFFECT);
  await page.keyboard.press('Control+z');
  expect((await activeInfo(page)).clipped['adjust']).toBe(false);
  expect(await compositeActive(page)).toEqual(FULL_EFFECT);
  expect((await activeInfo(page)).undo).toEqual([]);

  await page.keyboard.press('Control+Shift+z');
  expect((await activeInfo(page)).clipped['adjust']).toBe(true);
  await page.keyboard.press('Control+Shift+z');
  expect((await activeInfo(page)).clipped['adjust']).toBe(false);
  expect((await activeInfo(page)).undo).toEqual(['Create Clipping Mask', 'Release Clipping Mask']);
  expect(await compositeActive(page)).toEqual(FULL_EFFECT);
});

test('bottom layers and groups cannot be clipping members in the menu', async ({ page }) => {
  await rowName(page, 'outside').click();
  let menu = await openLayerMenu(page);
  const createForBottom = menu.getByRole('menuitem', {
    name: /^Create Clipping Mask/,
  });
  await expect(createForBottom).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  await rowName(page, 'group').click();
  menu = await openLayerMenu(page);
  const createForGroup = menu.getByRole('menuitem', {
    name: /^Create Clipping Mask/,
  });
  await expect(createForGroup).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  const info = await activeInfo(page);
  expect(info.undo).toEqual([]);
  expect(Object.values(info.clipped).every((clipped) => !clipped)).toBe(true);
});

test('Alt-clicking the seam below a row toggles that row without selecting it', async ({
  page,
}) => {
  await rowName(page, 'outside').click();
  expect((await activeInfo(page)).active).toBe('outside');

  const box = (await row(page, 'adjust').boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height - 1;
  await page.keyboard.down('Alt');
  await page.mouse.click(x, y);
  await page.keyboard.up('Alt');

  let info = await activeInfo(page);
  expect(info.clipped['adjust']).toBe(true);
  expect(info.active).toBe('outside');
  expect(info.undo).toEqual(['Create Clipping Mask']);

  await page.keyboard.down('Alt');
  await page.mouse.click(x, y);
  await page.keyboard.up('Alt');

  info = await activeInfo(page);
  expect(info.clipped['adjust']).toBe(false);
  expect(info.active).toBe('outside');
  expect(info.undo).toEqual(['Create Clipping Mask', 'Release Clipping Mask']);
});

test('deleting a clipping base releases the orphan chain instead of compositing it unclipped', async ({
  page,
}) => {
  await page.keyboard.press('Control+Alt+g');
  expect((await activeInfo(page)).clipped['adjust']).toBe(true);

  await rowName(page, 'base').click();
  const menu = await openLayerMenu(page);
  await menu.getByRole('menuitem', { name: 'Delete Layers', exact: true }).click();

  let info = await activeInfo(page);
  expect(info.clipped['base']).toBeUndefined();
  expect(info.clipped['adjust']).toBe(false);
  expect(info.undo).toEqual(['Create Clipping Mask', 'Delete Layers']);
  expect(await compositeActive(page)).toEqual(FULL_EFFECT);

  await page.keyboard.press('Control+z');
  info = await activeInfo(page);
  expect(info.clipped['base']).toBe(false);
  expect(info.clipped['adjust']).toBe(true);
  expect(await compositeActive(page)).toEqual(CLIPPED_EFFECT);
});
