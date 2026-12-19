import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type FloodFillModule = typeof import('../../src/core/selection/floodFill.ts');
type MorphologyModule = typeof import('../../src/core/selection/morphology.ts');
type RasterizeModule = typeof import('../../src/core/selection/rasterize.ts');
type SelectionCoreModule = typeof import('../../src/core/selection/selection.ts');
type SelectionActionsModule = typeof import('../../src/state/actions/selection.ts');
type ReferenceModule = typeof import('../../src/core/compositing/reference.ts');
type Document = import('../../src/core/document/types.ts').Document;
type Rect = import('../../src/core/document/types.ts').Rect;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
/** Device (= CSS, DPR 1) px per document px in the test view. */
const ZOOM = 10;
const PAN = 40;

interface Point {
  x: number;
  y: number;
}

interface WandOptions {
  tolerance: number;
  contiguous: boolean;
  antiAlias: boolean;
}

const DEFAULTS: WandOptions = { tolerance: 32, contiguous: true, antiAlias: true };

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const optionsBar = (page: Page) => page.locator('[data-slot="options"]');

/**
 * Opens a W×H document at 1000 %, pan 40 px, with two layers:
 * - `base` (active, document-sized): left half red (with a slightly lighter red square inside,
 *   within the default tolerance), right half blue, plus a separate red island on the right;
 * - `top` (20×10 at 10,10, 50 % opacity): opaque green, so the composite differs from `base`.
 */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const layer = (id: string, width: number, height: number, x: number, y: number) => ({
        id,
        name: id,
        kind: 'pixel' as const,
        visible: true,
        locked: false,
        opacity: id === 'top' ? 0.5 : 1,
        mask: null,
        clipped: false,
        blendMode: 'normal' as const,
        buffer: `buf-${id}`,
        width,
        height,
        offsetX: x,
        offsetY: y,
      });
      const doc: Document = {
        id: 'wand-fixture',
        name: 'Wand',
        width: w,
        height: h,
        ppi: 72,
        layers: [layer('base', w, h, 0, 0), layer('top', 20, 10, 10, 10)],
        activeLayerId: 'base',
        selectedLayerIds: ['base'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      };
      const base = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let rgba = x < w / 2 ? [200, 30, 20, 255] : [20, 40, 210, 255];
          if (x >= 4 && x < 10 && y >= 3 && y < 9) rgba = [220, 50, 40, 255];
          if (x >= 30 && x < 36 && y >= 2 && y < 7) rgba = [200, 30, 20, 255];
          base.set(rgba, (y * w + x) * 4);
        }
      }
      const top = new Uint8ClampedArray(20 * 10 * 4);
      for (let i = 0; i < top.length; i += 4) top.set([30, 200, 60, 255], i);
      return documents.openLoadedDocument({
        doc,
        name: 'Wand',
        filePath: 'C:/wand.pvs',
        buffers: new Map([
          ['buf-base', base],
          ['buf-top', top],
        ]),
      });
    },
    { w: W, h: H },
  );
  await expect
    .poll(() =>
      page.evaluate(async (docId) => {
        const state = (await import(
          '/src/app/canvas/viewportState.ts' as string
        )) as ViewportStateModule;
        return state.getViewport(docId) !== undefined;
      }, id),
    )
    .toBe(true);
  await page.evaluate(
    async ({ docId, zoom, pan }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const v = state.getViewport(docId)!;
      state.setViewport(docId, { ...v, zoom, panX: pan, panY: pan });
    },
    { docId: id, zoom: ZOOM, pan: PAN },
  );
  await expect(surface(page)).toBeVisible();
  return id;
}

/** Client (page CSS px) position of the centre of document pixel (x, y). */
async function clientPoint(page: Page, id: string, p: Point): Promise<Point> {
  return page.evaluate(
    async ({ docId, px, py }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const geometry = (await import('/src/core/geometry/viewport.ts' as string)) as ViewportModule;
      const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
      const s = geometry.docToScreen(state.getViewport(docId)!, { x: px + 0.5, y: py + 0.5 });
      return { x: rect.left + s.x, y: rect.top + s.y };
    },
    { docId: id, px: p.x, py: p.y },
  );
}

/** A click on document pixel `p`, with modifier keys held from before the press. */
async function click(page: Page, id: string, p: Point, modifiers: string[] = []) {
  const c = await clientPoint(page, id, p);
  await page.mouse.move(c.x, c.y);
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.down();
  await page.mouse.up();
  for (const key of modifiers) await page.keyboard.up(key);
  // Alt arms the menubar on release: disarm it.
  if (modifiers.includes('Alt')) await page.keyboard.press('Escape');
}

/** The active document's selection alpha (null = no selection). */
async function selectionAlpha(page: Page): Promise<number[] | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const selection = state.documents[state.activeDocumentId!]!.doc.selection;
    return selection ? [...selection.alpha] : null;
  });
}

async function undoLabel(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabel;
  });
}

/** `floodFill` on the CPU composite (`all`) or on the `base` layer's own pixels (`current`). */
async function expectedFill(
  page: Page,
  source: 'all' | 'current',
  seed: Point,
  options: WandOptions = DEFAULTS,
): Promise<number[]> {
  return page.evaluate(
    async ({ src, sx, sy, opts }) => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const reference = (await import(
        '/src/core/compositing/reference.ts' as string
      )) as ReferenceModule;
      const fill = (await import('/src/core/selection/floodFill.ts' as string)) as FloodFillModule;
      const state = store.getAppStore().getState();
      const doc = state.documents[state.activeDocumentId!]!.doc;
      const rgba =
        src === 'all'
          ? reference.compositeDocument(doc, state.bufferStore).toStraightRgba8()
          : state.bufferStore.get('buf-base')!;
      return [...fill.floodFill(rgba, doc.width, doc.height, sx, sy, opts)];
    },
    { src: source, sx: seed.x, sy: seed.y, opts: options },
  );
}

/** `combine(a, b, mode)` of two coverage masks. */
async function combined(page: Page, a: number[], b: number[], mode: 'add' | 'subtract') {
  return page.evaluate(
    async ({ w, h, ma, mb, m }) => {
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const sel = (mask: number[]) => core.selectionFromAlpha(w, h, Uint8Array.from(mask));
      return [...core.combine(sel(ma), sel(mb), m).alpha];
    },
    { w: W, h: H, ma: a, mb: b, m: mode },
  );
}

async function setOption(page: Page, key: string, value: string | number | boolean) {
  await page.evaluate(
    async ({ k, v }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption('magic-wand', k, v);
    },
    { k: key, v: value },
  );
}

/** Sets a non-AA rectangular selection through the selection action; returns its mask. */
async function selectRect(page: Page, rect: Rect): Promise<number[]> {
  return page.evaluate(
    async ({ w, h, r }) => {
      const raster = (await import(
        '/src/core/selection/rasterize.ts' as string
      )) as RasterizeModule;
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActionsModule;
      const alpha = raster.rasterizeRect(w, h, r, { antiAlias: false });
      actions.setSelection(core.selectionFromAlpha(w, h, alpha), 'Rectangular Marquee');
      return [...alpha];
    },
    { w: W, h: H, r: rect },
  );
}

type Kind = 'expand' | 'contract' | 'smooth' | 'feather' | 'border';

/** The morphology / feather reference result for `mask`. */
async function expectedModify(page: Page, mask: number[], kind: Kind, amount: number) {
  return page.evaluate(
    async ({ w, h, m, k, a }) => {
      const morph = (await import(
        '/src/core/selection/morphology.ts' as string
      )) as MorphologyModule;
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const alpha = Uint8Array.from(m);
      if (k === 'feather') return [...core.feather(core.selectionFromAlpha(w, h, alpha), a).alpha];
      return [...morph[k](alpha, w, h, a)];
    },
    { w: W, h: H, m: mask, k: kind, a: amount },
  );
}

async function openModify(page: Page, label: string) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Select', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Modify' }).hover();
  await page.getByRole('menuitem', { name: `${label}\u2026` }).click();
}

const dialog = (page: Page) => page.getByRole('dialog');
const amountField = (page: Page) => page.getByTestId('select-modify-amount');

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Magic Wand', () => {
  test('W selects the wand; a click equals floodFill on the composite, undoably', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('w');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'magic-wand');

    const seed = { x: 2, y: 20 };
    const expected = await expectedFill(page, 'all', seed);
    // Sanity: the fixture makes the composite and the layer differ around the seed.
    expect(expected).not.toEqual(await expectedFill(page, 'current', seed));
    await click(page, id, seed);
    expect(await selectionAlpha(page)).toEqual(expected);
    expect(await undoLabel(page)).toBe('Magic Wand');

    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toBeNull();
    await page.keyboard.press('Control+Shift+z');
    expect(await selectionAlpha(page)).toEqual(expected);

    // Options: global (non-contiguous) mode, tolerance 0 and no anti-alias.
    await setOption(page, 'contiguous', false);
    await setOption(page, 'tolerance', 0);
    await setOption(page, 'antiAlias', false);
    const global = { tolerance: 0, contiguous: false, antiAlias: false };
    await click(page, id, seed);
    expect(await selectionAlpha(page)).toEqual(await expectedFill(page, 'all', seed, global));
  });

  test('Current Layer equals floodFill on the active layer pixels in document space', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('w');
    await setOption(page, 'sampleLayers', 'current');
    const seed = { x: 2, y: 20 };
    await click(page, id, seed);
    expect(await selectionAlpha(page)).toEqual(await expectedFill(page, 'current', seed));

    await setOption(page, 'tolerance', 10);
    await click(page, id, { x: 5, y: 5 });
    expect(await selectionAlpha(page)).toEqual(
      await expectedFill(page, 'current', { x: 5, y: 5 }, { ...DEFAULTS, tolerance: 10 }),
    );
  });

  test('Shift-click adds and Alt-click subtracts, each its own step', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('w');
    await setOption(page, 'sampleLayers', 'current');
    const a = { x: 2, y: 20 };
    const b = { x: 32, y: 4 };
    const c = { x: 6, y: 5 };
    const fillA = await expectedFill(page, 'current', a);
    const fillB = await expectedFill(page, 'current', b);
    const fillC = await expectedFill(
      page,
      'current',
      { x: 6, y: 5 },
      { ...DEFAULTS, tolerance: 0 },
    );

    await click(page, id, a);
    await click(page, id, b, ['Shift']);
    const added = await combined(page, fillA, fillB, 'add');
    expect(await selectionAlpha(page)).toEqual(added);
    expect(await undoLabel(page)).toBe('Magic Wand');

    await setOption(page, 'tolerance', 0);
    await click(page, id, c, ['Alt']);
    expect(await selectionAlpha(page)).toEqual(await combined(page, added, fillC, 'subtract'));

    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toEqual(added);
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toEqual(fillA);
  });
});

test.describe('Select > Modify', () => {
  test('items are disabled without a selection', async ({ page }) => {
    await openFixture(page);
    await page.getByRole('menubar').getByRole('menuitem', { name: 'Select', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Modify' }).hover();
    for (const kind of ['expand', 'contract', 'smooth', 'feather', 'border']) {
      await expect(page.locator(`[data-item-id="select.modify.${kind}"]`)).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    }
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+F6');
    await expect(dialog(page)).toHaveCount(0);
  });

  test('each command equals the morphology / feather result and is undoable', async ({ page }) => {
    await openFixture(page);
    const cases: [Kind, string, number, string][] = [
      ['expand', 'Expand', 3, 'Expand Selection'],
      ['contract', 'Contract', 2, 'Contract Selection'],
      ['smooth', 'Smooth', 2, 'Smooth Selection'],
      ['feather', 'Feather', 2.5, 'Feather Selection'],
      ['border', 'Border', 4, 'Border Selection'],
    ];
    // An L shape, so Smooth changes something.
    const base = await selectRect(page, { x: 8, y: 6, width: 14, height: 12 });
    await page.evaluate(async () => {
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActionsModule;
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const state = store.getAppStore().getState();
      const sel = state.documents[state.activeDocumentId!]!.doc.selection!;
      const alpha = sel.alpha.slice();
      alpha[6 * 40 + 21] = 0;
      alpha[7 * 40 + 22] = 255;
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      actions.setSelection(core.selectionFromAlpha(40, 30, alpha), 'Edit');
    });
    const shape = (await selectionAlpha(page))!;
    expect(shape).not.toEqual(base);

    for (const [kind, label, amount, historyLabel] of cases) {
      await openModify(page, label);
      await expect(dialog(page)).toBeVisible();
      await expect(amountField(page)).toBeFocused();
      await amountField(page).fill(String(amount));
      await page.keyboard.press('Enter');
      await expect(dialog(page)).toHaveCount(0);
      expect(await selectionAlpha(page)).toEqual(await expectedModify(page, shape, kind, amount));
      expect(await undoLabel(page)).toBe(historyLabel);
      await page.keyboard.press('Control+z');
      expect(await selectionAlpha(page)).toEqual(shape);
      await page.keyboard.press('Control+Shift+z');
      expect(await selectionAlpha(page)).toEqual(await expectedModify(page, shape, kind, amount));
      await page.keyboard.press('Control+z');
    }
  });

  test('the dialog rejects out-of-range values, Cancel changes nothing, Shift+F6 feathers', async ({
    page,
  }) => {
    await openFixture(page);
    const shape = await selectRect(page, { x: 5, y: 5, width: 10, height: 8 });

    await openModify(page, 'Expand');
    await amountField(page).fill('101');
    await expect(page.getByRole('alert')).toContainText('1\u2013100');
    await expect(dialog(page).locator('[data-dialog-primary]')).toBeDisabled();
    await amountField(page).fill('0');
    await expect(dialog(page).locator('[data-dialog-primary]')).toBeDisabled();
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await selectionAlpha(page)).toEqual(shape);
    expect(await undoLabel(page)).toBe('Rectangular Marquee');

    await page.keyboard.press('Shift+F6');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('heading')).toHaveText('Feather Selection');
    await amountField(page).fill('251');
    await expect(dialog(page).locator('[data-dialog-primary]')).toBeDisabled();
    await amountField(page).fill('3');
    await dialog(page).locator('[data-dialog-primary]').click();
    expect(await selectionAlpha(page)).toEqual(await expectedModify(page, shape, 'feather', 3));
    expect(await undoLabel(page)).toBe('Feather Selection');
  });
});
