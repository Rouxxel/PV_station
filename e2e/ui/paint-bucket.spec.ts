import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type FloodFillModule = typeof import('../../src/core/selection/floodFill.ts');
type RasterizeModule = typeof import('../../src/core/selection/rasterize.ts');
type SelectionCoreModule = typeof import('../../src/core/selection/selection.ts');
type SelectionActionsModule = typeof import('../../src/state/actions/selection.ts');
type ReferenceModule = typeof import('../../src/core/compositing/reference.ts');
type FillReferenceModule = typeof import('../../src/core/fill/fillReference.ts');
type ColorsModule = typeof import('../../src/state/actions/colors.ts');
type LayersModule = typeof import('../../src/state/actions/layers.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type Document = import('../../src/core/document/types.ts').Document;
type Rect = import('../../src/core/document/types.ts').Rect;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
const ZOOM = 10;
const PAN = 40;
const FG = '#10e060';

interface Point {
  x: number;
  y: number;
}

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
        id: 'bucket-fixture',
        name: 'Bucket',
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
        name: 'Bucket',
        filePath: 'C:/bucket.pvs',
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
    async ({ docId, zoom, pan, fg }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const colors = (await import('/src/state/actions/colors.ts' as string)) as ColorsModule;
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      const v = state.getViewport(docId)!;
      state.setViewport(docId, { ...v, zoom, panX: pan, panY: pan });
      colors.setForeground(fg);
      registry.activateTool('paint-bucket');
    },
    { docId: id, zoom: ZOOM, pan: PAN, fg: FG },
  );
  await expect(surface(page)).toBeVisible();
  await expect(optionsBar(page)).toHaveAttribute('data-tool', 'paint-bucket');
  return id;
}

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

/** Clicks document pixel `p` and waits for the history push to land. */
async function click(page: Page, id: string, p: Point) {
  const c = await clientPoint(page, id, p);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.up();
  await settled(page);
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    await history.historySettled();
  });
}

async function basePixels(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return [...store.getAppStore().getState().bufferStore.get('buf-base')!];
  });
}

async function undoLabel(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabel;
  });
}

async function setOption(page: Page, key: string, value: string | number | boolean) {
  await page.evaluate(
    async ({ k, v }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption('paint-bucket', k, v);
    },
    { k: key, v: value },
  );
}

interface Expected {
  /** The flood-fill coverage (× the selection, when given). */
  coverage: number[];
  /** `fillBlockReference` of `base` through `coverage` with the foreground colour. */
  pixels: number[];
}

/** The expected coverage and pixels for a default-options click on `seed`. */
async function expected(
  page: Page,
  source: 'all' | 'current',
  seed: Point,
  before: number[],
  selection: number[] | null = null,
): Promise<Expected> {
  return page.evaluate(
    async ({ src, sx, sy, fg, base, sel }) => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const reference = (await import(
        '/src/core/compositing/reference.ts' as string
      )) as ReferenceModule;
      const flood = (await import('/src/core/selection/floodFill.ts' as string)) as FloodFillModule;
      const fillRef = (await import(
        '/src/core/fill/fillReference.ts' as string
      )) as FillReferenceModule;
      const state = store.getAppStore().getState();
      const doc = state.documents[state.activeDocumentId!]!.doc;
      const pixels = Uint8ClampedArray.from(base);
      const buffers = new Map(state.bufferStore);
      buffers.set('buf-base', pixels);
      const rgba =
        src === 'all' ? reference.compositeDocument(doc, buffers).toStraightRgba8() : pixels;
      const mask = flood.floodFill(rgba, doc.width, doc.height, sx, sy, {
        tolerance: 32,
        contiguous: true,
        antiAlias: true,
      });
      const coverage = sel ? mask.map((m, i) => Math.round((m * sel[i]!) / 255)) : mask;
      const color: [number, number, number] = [
        parseInt(fg.slice(1, 3), 16),
        parseInt(fg.slice(3, 5), 16),
        parseInt(fg.slice(5, 7), 16),
      ];
      const out = fillRef.fillBlockReference(
        { pixels, width: doc.width, height: doc.height, channels: 4 },
        coverage,
        { color, opacity: 1, blendMode: 'normal' },
      );
      return { coverage: [...coverage], pixels: [...out] };
    },
    { src: source, sx: seed.x, sy: seed.y, fg: FG, base: before, sel: selection },
  );
}

/**
 * Pixels with coverage 0 keep their exact bytes; covered pixels match the reference within
 * ±2/255; fully covered pixels changed.
 */
function expectFilled(actual: number[], before: number[], exp: Expected) {
  let covered = 0;
  for (let p = 0; p < exp.coverage.length; p++) {
    const px = actual.slice(p * 4, p * 4 + 4);
    if (exp.coverage[p] === 0) {
      expect(px, `pixel ${p} unchanged`).toEqual(before.slice(p * 4, p * 4 + 4));
      continue;
    }
    covered++;
    for (let c = 0; c < 4; c++) {
      expect(Math.abs(px[c]! - exp.pixels[p * 4 + c]!), `pixel ${p} channel ${c}`).toBeLessThan(3);
    }
    if (exp.coverage[p] === 255) {
      expect(px, `pixel ${p} changed`).not.toEqual(before.slice(p * 4, p * 4 + 4));
    }
  }
  expect(covered).toBeGreaterThan(0);
}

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

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Paint Bucket', () => {
  test('a click fills the floodFill region of the composite, undoably', async ({ page }) => {
    const id = await openFixture(page);
    const before = await basePixels(page);
    const seed = { x: 2, y: 20 };
    const exp = await expected(page, 'all', seed, before);
    // Sanity: anti-aliasing gives partial coverage somewhere.
    expect(exp.coverage.some((c) => c > 0 && c < 255)).toBe(true);

    await click(page, id, seed);
    const after = await basePixels(page);
    expectFilled(after, before, exp);
    expect(await undoLabel(page)).toBe('Paint Bucket');

    await page.keyboard.press('Control+z');
    await settled(page);
    expect(await basePixels(page)).toEqual(before);
    await page.keyboard.press('Control+Shift+z');
    await settled(page);
    expect(await basePixels(page)).toEqual(after);
  });

  test('with a selection nothing outside it changes', async ({ page }) => {
    const id = await openFixture(page);
    const sel = await selectRect(page, { x: 0, y: 0, width: 12, height: 15 });
    const before = await basePixels(page);
    const seed = { x: 2, y: 2 };
    const exp = await expected(page, 'all', seed, before, sel);
    await click(page, id, seed);
    const after = await basePixels(page);
    expectFilled(after, before, exp);
    for (let p = 0; p < W * H; p++) {
      if (sel[p] === 0)
        expect(after.slice(p * 4, p * 4 + 4)).toEqual(before.slice(p * 4, p * 4 + 4));
    }
  });

  test('Current Layer samples the active layer, All Layers the composite', async ({ page }) => {
    const id = await openFixture(page);
    const before = await basePixels(page);
    const seed = { x: 2, y: 20 };
    const all = await expected(page, 'all', seed, before);
    const current = await expected(page, 'current', seed, before);
    expect(current.coverage).not.toEqual(all.coverage);

    await setOption(page, 'sampleLayers', 'current');
    await click(page, id, seed);
    expectFilled(await basePixels(page), before, current);
  });

  test('a locked layer refuses, as does a click outside the document', async ({ page }) => {
    const id = await openFixture(page);
    const before = await basePixels(page);
    await page.evaluate(async () => {
      const layers = (await import('/src/state/actions/layers.ts' as string)) as LayersModule;
      layers.setLocked('base', true);
    });
    const label = await undoLabel(page);
    await click(page, id, { x: 2, y: 20 });
    expect(await basePixels(page)).toEqual(before);
    expect(await undoLabel(page)).toBe(label);

    await page.evaluate(async () => {
      const layers = (await import('/src/state/actions/layers.ts' as string)) as LayersModule;
      layers.setLocked('base', false);
    });
    await click(page, id, { x: -2, y: 5 });
    expect(await basePixels(page)).toEqual(before);
    expect(await undoLabel(page)).toBe('Unlock Layer');
  });
});
