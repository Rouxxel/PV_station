import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type RasterizeModule = typeof import('../../src/core/selection/rasterize.ts');
type SelectionPassModule = typeof import('../../src/render/passes/selection.pass.ts');
type Document = import('../../src/core/document/types.ts').Document;
type Rect = import('../../src/core/document/types.ts').Rect;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
/** Device (= CSS, DPR 1) px per document px in the test view. */
const ZOOM = 10;
const PAN = 40;
const FILL = [200, 40, 10, 255];

interface Point {
  x: number;
  y: number;
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const optionsBar = (page: Page) => page.locator('[data-slot="options"]');

/** Opens a W×H document with one opaque layer at 1000 %, pan 40 px. */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, rgba }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'lasso-fixture',
        name: 'Lasso',
        width: w,
        height: h,
        ppi: 72,
        layers: [
          {
            id: 'layer',
            name: 'Layer 1',
            kind: 'pixel',
            visible: true,
            locked: false,
            opacity: 1,
            mask: null,
            clipped: false,
            blendMode: 'normal',
            buffer: 'buf-layer',
            width: w,
            height: h,
            offsetX: 0,
            offsetY: 0,
          },
        ],
        activeLayerId: 'layer',
        selectedLayerIds: ['layer'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      };
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < pixels.length; i += 4) pixels.set(rgba, i);
      return documents.openLoadedDocument({
        doc,
        name: 'Lasso',
        filePath: 'C:/lasso.pvs',
        buffers: new Map([['buf-layer', pixels]]),
      });
    },
    { w: W, h: H, rgba: FILL },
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

/** Client (page CSS px) position of document point (x, y). */
async function clientPoint(page: Page, id: string, p: Point): Promise<Point> {
  return page.evaluate(
    async ({ docId, px, py }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const geometry = (await import('/src/core/geometry/viewport.ts' as string)) as ViewportModule;
      const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
      const s = geometry.docToScreen(state.getViewport(docId)!, { x: px, y: py });
      return { x: rect.left + s.x, y: rect.top + s.y };
    },
    { docId: id, px: p.x, py: p.y },
  );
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

/** Clicks at document points, in order. */
async function clickAt(page: Page, id: string, points: Point[], modifiers: string[] = []) {
  for (const p of points) {
    const c = await clientPoint(page, id, p);
    for (const key of modifiers) await page.keyboard.down(key);
    await page.mouse.click(c.x, c.y);
    for (const key of modifiers) await page.keyboard.up(key);
  }
}

/** `rasterizePolygon` of document points (non-zero rule). */
async function polygonAlpha(page: Page, points: Point[], antiAlias = true): Promise<number[]> {
  return page.evaluate(
    async ({ w, h, pts, aa }) => {
      const raster = (await import(
        '/src/core/selection/rasterize.ts' as string
      )) as RasterizeModule;
      return [...raster.rasterizePolygon(w, h, pts, { antiAlias: aa, fillRule: 'nonzero' })];
    },
    { w: W, h: H, pts: points, aa: antiAlias },
  );
}

async function selectionBounds(page: Page): Promise<Rect | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.doc.selection?.bounds ?? null;
  });
}

async function preview(page: Page) {
  return page.evaluate(async () => {
    const pass = (await import(
      '/src/render/passes/selection.pass.ts' as string
    )) as SelectionPassModule;
    return pass.getSelectionPreview();
  });
}

async function selectPolygonal(page: Page) {
  await page.keyboard.press('l');
  await page.keyboard.press('Shift+L');
  await expect(optionsBar(page)).toHaveAttribute('data-tool', 'lasso-polygon');
}

const POLYGON: Point[] = [
  { x: 5, y: 4 },
  { x: 25, y: 6 },
  { x: 18, y: 22 },
  { x: 6, y: 17 },
];

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Lasso tools', () => {
  test('L selects the lasso and Shift+L cycles to the polygonal lasso', async ({ page }) => {
    await openFixture(page);
    await page.keyboard.press('l');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'lasso');
    await page.keyboard.press('Shift+L');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'lasso-polygon');
    await page.keyboard.press('Shift+L');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'lasso');
  });

  test('a scripted polygon equals rasterizePolygon of the document points, undoably', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await selectPolygonal(page);
    await clickAt(page, id, POLYGON);
    // The live outline follows the vertices plus the rubber band.
    const live = await preview(page);
    expect(live?.shape).toBe('path');
    await page.keyboard.press('Enter');
    expect(await preview(page)).toBeNull();
    const expected = await polygonAlpha(page, POLYGON);
    expect(await selectionAlpha(page)).toEqual(expected);
    expect(await undoLabel(page)).toBe('Polygonal Lasso');
    const dirty = await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const state = store.getAppStore().getState();
      return state.documents[state.activeDocumentId!]!.dirty;
    });
    expect(dirty).toBe(false);
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toBeNull();
    await page.keyboard.press('Control+Shift+z');
    expect(await selectionAlpha(page)).toEqual(expected);

    // Without anti-aliasing, closed by clicking the first vertex.
    await page.evaluate(async () => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption('lasso-polygon', 'antiAlias', false);
    });
    await clickAt(page, id, [...POLYGON, POLYGON[0]!]);
    expect(await selectionAlpha(page)).toEqual(await polygonAlpha(page, POLYGON, false));
  });

  test('a double-click closes the polygon', async ({ page }) => {
    const id = await openFixture(page);
    await selectPolygonal(page);
    await clickAt(page, id, POLYGON.slice(0, 3));
    const last = await clientPoint(page, id, POLYGON[3]!);
    await page.mouse.dblclick(last.x, last.y);
    expect(await selectionAlpha(page)).toEqual(await polygonAlpha(page, POLYGON));
  });

  test('Escape during a polygon leaves the selection unchanged', async ({ page }) => {
    const id = await openFixture(page);
    await selectPolygonal(page);
    await page.keyboard.press('Control+a');
    const before = await selectionAlpha(page);
    await clickAt(page, id, POLYGON.slice(0, 3));
    await page.keyboard.press('Escape');
    expect(await preview(page)).toBeNull();
    expect(await selectionAlpha(page)).toEqual(before);
    expect(await undoLabel(page)).toBe('Select All');
    // Enter afterwards does nothing: the polygon is gone.
    await page.keyboard.press('Enter');
    expect(await selectionAlpha(page)).toEqual(before);
  });

  test('Backspace and Delete remove the last vertex', async ({ page }) => {
    const id = await openFixture(page);
    await selectPolygonal(page);
    await clickAt(page, id, [...POLYGON, { x: 35, y: 28 }, { x: 2, y: 28 }]);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Enter');
    expect(await selectionAlpha(page)).toEqual(await polygonAlpha(page, POLYGON));
    // The keys went to the tool, not to the layer shortcuts: the layer is still there.
    const layers = await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const state = store.getAppStore().getState();
      return state.documents[state.activeDocumentId!]!.doc.layers.length;
    });
    expect(layers).toBe(1);
  });

  test('Shift constrains the polygonal segment to 45°', async ({ page }) => {
    const id = await openFixture(page);
    await selectPolygonal(page);
    await clickAt(page, id, [{ x: 5, y: 5 }]);
    await clickAt(page, id, [{ x: 20, y: 6 }], ['Shift']);
    const live = await preview(page);
    expect(live?.shape === 'path' ? live.points : null).toEqual([
      { x: 5, y: 5 },
      { x: 20, y: 5 },
    ]);
    await page.keyboard.press('Escape');
  });

  test('a freehand drag selects the area inside the path', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('l');
    const corners: Point[] = [
      { x: 5, y: 4 },
      { x: 20, y: 4 },
      { x: 20, y: 15 },
      { x: 5, y: 15 },
    ];
    const first = await clientPoint(page, id, corners[0]!);
    await page.mouse.move(first.x, first.y);
    await page.mouse.down();
    for (const corner of corners.slice(1)) {
      const c = await clientPoint(page, id, corner);
      await page.mouse.move(c.x, c.y, { steps: 5 });
    }
    const live = await preview(page);
    expect(live?.shape).toBe('path');
    await page.mouse.up();
    expect(await selectionBounds(page)).toEqual({ x: 5, y: 4, width: 15, height: 11 });
    expect(await selectionAlpha(page)).toEqual(await polygonAlpha(page, corners));
    expect(await undoLabel(page)).toBe('Lasso');
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toBeNull();
  });

  test('canvas keys reach the active tool: Escape cancels a marquee drag', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    const a = await clientPoint(page, id, { x: 5, y: 5 });
    const b = await clientPoint(page, id, { x: 15, y: 12 });
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 4 });
    await page.keyboard.press('Escape');
    expect(await preview(page)).toBeNull();
    await page.mouse.up();
    expect(await selectionAlpha(page)).toBeNull();
  });
});
