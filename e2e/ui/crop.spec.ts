import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type SelectionCoreModule = typeof import('../../src/core/selection/selection.ts');
type CropPassModule = typeof import('../../src/render/passes/crop.pass.ts');
type Document = import('../../src/core/document/types.ts').Document;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
const ZOOM = 10;
const PAN = 40;

interface Point {
  x: number;
  y: number;
}

const optionsBar = (page: Page) => page.locator('[data-slot="options"]');

/**
 * Opens a W×H document: `base` covering the canvas (pixel (x, y) = [x, y, 7, 255]) with a ramp
 * mask, `wide` 50×10 hanging 5 px outside on the left and right, two guides and a selection.
 */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const layer = (id: string, width: number, height: number, x: number, y: number) => ({
        id,
        name: id,
        kind: 'pixel' as const,
        visible: true,
        locked: false,
        opacity: 1,
        mask: null as { buffer: string; enabled: boolean } | null,
        clipped: false,
        blendMode: 'normal' as const,
        buffer: `buf-${id}`,
        width,
        height,
        offsetX: x,
        offsetY: y,
      });
      const base = { ...layer('base', w, h, 0, 0), mask: { buffer: 'mask-base', enabled: true } };
      const wide = layer('wide', 50, 10, -5, 5);
      const alpha = new Uint8Array(w * h);
      for (let y = 8; y < 20; y++) for (let x = 8; x < 20; x++) alpha[y * w + x] = 255;
      const doc: Document = {
        id: 'crop-fixture',
        name: 'Crop',
        width: w,
        height: h,
        ppi: 72,
        layers: [base, wide],
        activeLayerId: 'base',
        selectedLayerIds: ['base'],
        selection: core.selectionFromAlpha(w, h, alpha),
        guides: [
          { id: 'gx', axis: 'x', position: 12 },
          { id: 'gy', axis: 'y', position: 2 },
        ],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      };
      const basePixels = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) basePixels.set([x, y, 7, 255], (y * w + x) * 4);
      }
      const widePixels = new Uint8ClampedArray(50 * 10 * 4);
      for (let i = 0; i < widePixels.length; i += 4) widePixels.set([200, 40, 10, 255], i);
      const mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = i % 256;
      return documents.openLoadedDocument({
        doc,
        name: 'Crop',
        filePath: 'C:/crop.pvs',
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          ['buf-base', basePixels],
          ['buf-wide', widePixels],
          ['mask-base', mask],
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
      const s = geometry.docToScreen(state.getViewport(docId)!, { x: px, y: py });
      return { x: rect.left + s.x, y: rect.top + s.y };
    },
    { docId: id, px: p.x, py: p.y },
  );
}

async function drag(page: Page, id: string, from: Point, to: Point) {
  const a = await clientPoint(page, id, from);
  const b = await clientPoint(page, id, to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 6 });
  await page.mouse.up();
}

/** Everything a crop touches, as plain data: size, tree, guides, selection, every buffer. */
async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const doc = state.documents[state.activeDocumentId!]!.doc;
    const buffers: Record<string, number[]> = {};
    for (const [id, pixels] of state.bufferStore) buffers[id] = [...pixels];
    return {
      width: doc.width,
      height: doc.height,
      layers: JSON.parse(JSON.stringify(doc.layers)) as unknown,
      guides: doc.guides,
      selection: doc.selection
        ? { ...doc.selection, alpha: [...doc.selection.alpha] }
        : (null as null | Record<string, unknown>),
      buffers,
    };
  });
}

async function undoLabel(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabel;
  });
}

async function setOption(page: Page, key: string, value: number | boolean) {
  await page.evaluate(
    async ({ k, v }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption('crop', k, v);
    },
    { k: key, v: value },
  );
}

async function cropRect(page: Page) {
  return page.evaluate(async () => {
    const pass = (await import('/src/render/passes/crop.pass.ts' as string)) as CropPassModule;
    return pass.getCropPreview()?.rect ?? null;
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Crop tool', () => {
  test('C frames the whole canvas and shows its size in W × H', async ({ page }) => {
    await openFixture(page);
    await page.keyboard.press('c');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'crop');
    expect(await cropRect(page)).toEqual({ x: 0, y: 0, width: W, height: H });
    await expect(optionsBar(page).getByRole('spinbutton', { name: 'W' })).toHaveValue('40');
    await expect(optionsBar(page).getByRole('spinbutton', { name: 'H' })).toHaveValue('30');
    await expect(
      optionsBar(page).getByRole('switch', { name: 'Delete Cropped Pixels' }),
    ).toBeChecked();
  });

  test('a drag and Enter crop; undo restores the document exactly, redo re-crops', async ({
    page,
  }) => {
    const id = await openFixture(page);
    const before = await snapshot(page);
    await page.keyboard.press('c');
    await drag(page, id, { x: 5, y: 4 }, { x: 25, y: 19 });
    expect(await cropRect(page)).toEqual({ x: 5, y: 4, width: 20, height: 15 });
    await page.keyboard.press('Enter');

    const after = await snapshot(page);
    expect(await undoLabel(page)).toBe('Crop');
    expect([after.width, after.height]).toEqual([20, 15]);
    // Delete Cropped Pixels (default): layers are cut to the canvas.
    expect(after.buffers['buf-base']!.length).toBe(20 * 15 * 4);
    expect(after.buffers['buf-base']!.slice(0, 4)).toEqual([5, 4, 7, 255]);
    expect(after.buffers['buf-wide']!.length).toBe(20 * 10 * 4);
    expect(after.buffers['mask-base']!.length).toBe(20 * 15);
    expect(after.buffers['mask-base']![0]).toBe((4 * W + 5) % 256);
    expect(after.guides).toEqual([
      { id: 'gx', axis: 'x', position: 7 },
      // y 2 → −2 is outside the new canvas.
    ]);
    expect(after.selection!.bounds).toEqual({ x: 3, y: 4, width: 12, height: 11 });
    // The view refits on the new canvas, and the rectangle frames it again.
    expect(await cropRect(page)).toEqual({ x: 0, y: 0, width: 20, height: 15 });

    await page.keyboard.press('Control+z');
    expect(await snapshot(page)).toEqual(before);
    await page.keyboard.press('Control+Shift+z');
    expect(await snapshot(page)).toEqual(after);
  });

  test('with Delete Cropped Pixels off the pixels outside the canvas are kept', async ({
    page,
  }) => {
    const id = await openFixture(page);
    const before = await snapshot(page);
    await page.keyboard.press('c');
    await setOption(page, 'deleteCropped', false);
    await drag(page, id, { x: 5, y: 4 }, { x: 25, y: 19 });
    await page.keyboard.press('Enter');
    const after = await snapshot(page);
    expect([after.width, after.height]).toEqual([20, 15]);
    expect(after.buffers['buf-base']).toEqual(before.buffers['buf-base']);
    expect(after.buffers['buf-wide']).toEqual(before.buffers['buf-wide']);
    const layers = after.layers as { id: string; offsetX: number; offsetY: number }[];
    expect(layers.map((l) => [l.id, l.offsetX, l.offsetY])).toEqual([
      ['base', -5, -4],
      ['wide', -10, 1],
    ]);
    await page.keyboard.press('Control+z');
    expect(await snapshot(page)).toEqual(before);
  });

  test('Esc cancels the rectangle and nothing is cropped', async ({ page }) => {
    const id = await openFixture(page);
    const before = await snapshot(page);
    const label = await undoLabel(page);
    await page.keyboard.press('c');
    await drag(page, id, { x: 5, y: 4 }, { x: 25, y: 19 });
    await page.keyboard.press('Escape');
    expect(await cropRect(page)).toEqual({ x: 0, y: 0, width: W, height: H });
    await page.keyboard.press('Enter');
    expect(await snapshot(page)).toEqual(before);
    expect(await undoLabel(page)).toBe(label);
  });

  test('handles resize the rectangle and W × H set its size', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('c');
    // Bottom-right handle of the whole-canvas rectangle.
    await drag(page, id, { x: W, y: H }, { x: 30, y: 20 });
    expect(await cropRect(page)).toEqual({ x: 0, y: 0, width: 30, height: 20 });
    // Moving the rectangle by dragging inside it.
    await drag(page, id, { x: 10, y: 10 }, { x: 15, y: 12 });
    expect(await cropRect(page)).toEqual({ x: 5, y: 2, width: 30, height: 20 });
    await setOption(page, 'width', 12);
    await setOption(page, 'height', 9);
    expect(await cropRect(page)).toEqual({ x: 5, y: 2, width: 12, height: 9 });
    await page.keyboard.press('Enter');
    const after = await snapshot(page);
    expect([after.width, after.height]).toEqual([12, 9]);
    expect(after.buffers['buf-base']!.slice(0, 4)).toEqual([5, 2, 7, 255]);
  });
});
