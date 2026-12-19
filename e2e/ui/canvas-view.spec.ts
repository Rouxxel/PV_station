import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type Viewport = import('../../src/core/geometry/viewport.ts').Viewport;
type CanvasViewProbe = import('../../src/app/canvas/CanvasView.tsx').CanvasViewProbe;

interface ScreenPoint {
  x: number;
  y: number;
}

test.use({ viewport: { width: 1280, height: 800 } });

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');

async function openDocument(page: Page, width: number, height: number): Promise<string> {
  return page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      return documents.newDocument({ width: w, height: h, background: 'white' });
    },
    { w: width, h: height },
  );
}

async function viewportOf(page: Page, id: string): Promise<Viewport | null> {
  return page.evaluate(async (docId) => {
    const state = (await import(
      '/src/app/canvas/viewportState.ts' as string
    )) as ViewportStateModule;
    return state.getViewport(docId) ?? null;
  }, id);
}

/** Opens a document and waits until its view has been measured. */
async function openMeasured(page: Page, width: number, height: number) {
  const id = await openDocument(page, width, height);
  await expect.poll(() => viewportOf(page, id)).not.toBeNull();
  return id;
}

/** The document point under a page (client) point, through the document's current viewport. */
async function docPointAt(page: Page, id: string, client: ScreenPoint): Promise<ScreenPoint> {
  return page.evaluate(
    async ({ docId, point }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const geometry = (await import('/src/core/geometry/viewport.ts' as string)) as ViewportModule;
      const canvas = document.querySelector('[data-slot="canvas-surface"]')!;
      const rect = canvas.getBoundingClientRect();
      return geometry.screenToDoc(state.getViewport(docId)!, {
        x: point.x - rect.left,
        y: point.y - rect.top,
      });
    },
    { docId: id, point: client },
  );
}

async function canvasPoint(page: Page, dx: number, dy: number): Promise<ScreenPoint> {
  const box = await surface(page).boundingBox();
  if (!box) throw new Error('canvas not laid out');
  return { x: box.x + dx, y: box.y + dy };
}

function expectSamePoint(after: ScreenPoint, before: ScreenPoint) {
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(0.5);
}

async function activeToolId(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return store.getAppStore().getState().activeToolId;
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(surface(page)).toBeVisible();
});

test.describe('at device pixel ratio 2', () => {
  test.use({ deviceScaleFactor: 2 });

  test('100 % shows one image pixel per device pixel', async ({ page }) => {
    const size = 32;
    const id = await openMeasured(page, size, size);
    expect((await viewportOf(page, id))?.zoom).toBe(1);

    // Swap in a 1-px checker, draw synchronously and read the canvas back in the same task.
    const result = await page.evaluate(
      async ({ docId, n }) => {
        const storeModule = (await import('/src/state/store.ts' as string)) as StoreModule;
        const viewState = (await import(
          '/src/app/canvas/viewportState.ts' as string
        )) as ViewportStateModule;
        const state = storeModule.getAppStore().getState();
        const layer = state.documents[docId]!.doc.layers[0]!;
        if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
        const checker = new Uint8ClampedArray(n * n * 4);
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const value = (x + y) % 2 === 0 ? 255 : 0;
            checker.set([value, value, value, 255], (y * n + x) * 4);
          }
        }
        state.bufferStore.set(layer.buffer, checker);

        const probe = (window as unknown as { __pvCanvas: CanvasViewProbe }).__pvCanvas;
        const drew = probe.flush();
        const { canvas } = probe;
        const gl = canvas.getContext('webgl2')!;
        const width = canvas.width;
        const height = canvas.height;
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const v = viewState.getViewport(docId)!;
        // readPixels rows are bottom-up.
        const at = (dx: number, dy: number) => {
          const offset = ((height - 1 - dy) * width + dx) * 4;
          return [...pixels.subarray(offset, offset + 4)];
        };
        const failures: string[] = [];
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const expected = (x + y) % 2 === 0 ? 255 : 0;
            const got = at(v.panX + x, v.panY + y);
            if (got[0] !== expected || got[1] !== expected || got[2] !== expected) {
              failures.push(`(${x},${y}) = ${got.join(',')}`);
            }
          }
        }
        return {
          drew,
          dpr: window.devicePixelRatio,
          width,
          height,
          cssWidth: canvas.getBoundingClientRect().width,
          cssHeight: canvas.getBoundingClientRect().height,
          pan: [v.panX, v.panY],
          outside: [at(v.panX - 1, v.panY), at(v.panX + n, v.panY + n - 1)],
          failures: failures.slice(0, 10),
          failureCount: failures.length,
        };
      },
      { docId: id, n: size },
    );

    expect(result.drew).toBe(true);
    expect(result.dpr).toBe(2);
    expect(Math.abs(result.width - result.cssWidth * 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(result.height - result.cssHeight * 2)).toBeLessThanOrEqual(1);
    expect(result.pan.every(Number.isInteger)).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.failureCount).toBe(0);
    // Outside the document the canvas stays transparent: the pasteboard shows through.
    expect(result.outside).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);
  });

  test('Ctrl+wheel zooms about the cursor at DPR 2', async ({ page }) => {
    const id = await openMeasured(page, 400, 300);
    const cursor = await canvasPoint(page, 211.5, 137.25);
    const before = await docPointAt(page, id, cursor);
    await page.mouse.move(cursor.x, cursor.y);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1.5);
    expectSamePoint(await docPointAt(page, id, cursor), before);
  });
});

test('Ctrl+wheel zooms about the cursor without zooming the page', async ({ page }) => {
  const id = await openMeasured(page, 400, 300);
  const cursor = await canvasPoint(page, 300, 200);
  const before = await docPointAt(page, id, cursor);
  await page.mouse.move(cursor.x, cursor.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1.5);
  expectSamePoint(await docPointAt(page, id, cursor), before);
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(2);
  await page.mouse.wheel(0, 100);
  await page.mouse.wheel(0, 100);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1);
  expectSamePoint(await docPointAt(page, id, cursor), before);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);
});

test('plain wheel pans vertically and Shift+wheel horizontally', async ({ page }) => {
  const id = await openMeasured(page, 400, 300);
  const start = (await viewportOf(page, id))!;
  const over = await canvasPoint(page, 100, 100);
  await page.mouse.move(over.x, over.y);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await viewportOf(page, id))?.panY).toBe(start.panY - 100);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 50);
  await page.keyboard.up('Shift');
  await expect.poll(async () => (await viewportOf(page, id))?.panX).toBe(start.panX - 50);
  expect((await viewportOf(page, id))?.panY).toBe(start.panY - 100);
  expect((await viewportOf(page, id))?.zoom).toBe(1);
});

test('Zoom tool click zooms in about the point and Alt-click zooms out', async ({ page }) => {
  const id = await openMeasured(page, 400, 300);
  await page.keyboard.press('z');
  expect(await activeToolId(page)).toBe('zoom');
  await expect(surface(page)).toHaveCSS('cursor', 'zoom-in');
  const point = await canvasPoint(page, 333, 222);
  const before = await docPointAt(page, id, point);
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1.5);
  expectSamePoint(await docPointAt(page, id, point), before);
  await page.keyboard.down('Alt');
  await page.mouse.click(point.x, point.y);
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up('Alt');
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBeCloseTo(2 / 3, 12);
  expectSamePoint(await docPointAt(page, id, point), before);
});

test('Space-drag pans 1:1 from any tool and returns to it', async ({ page }) => {
  const id = await openMeasured(page, 400, 300);
  await page.keyboard.press('z');
  const start = (await viewportOf(page, id))!;
  const from = await canvasPoint(page, 200, 200);
  await page.mouse.move(from.x, from.y);
  await page.keyboard.down('Space');
  await expect(surface(page)).toHaveCSS('cursor', 'grab');
  await page.mouse.down();
  await expect(surface(page)).toHaveCSS('cursor', 'grabbing');
  await page.mouse.move(from.x + 37, from.y - 21, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Space');
  const end = (await viewportOf(page, id))!;
  expect(end.panX - start.panX).toBe(37);
  expect(end.panY - start.panY).toBe(-21);
  expect(end.zoom).toBe(start.zoom);
  expect(await activeToolId(page)).toBe('zoom');
  await expect(surface(page)).toHaveCSS('cursor', 'zoom-in');
});

test('H selects the Hand, which pans by dragging', async ({ page }) => {
  const id = await openMeasured(page, 400, 300);
  await page.keyboard.press('h');
  expect(await activeToolId(page)).toBe('hand');
  await expect(surface(page)).toHaveCSS('cursor', 'grab');
  const start = (await viewportOf(page, id))!;
  const from = await canvasPoint(page, 150, 150);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x - 12, from.y + 30, { steps: 4 });
  await page.mouse.up();
  const end = (await viewportOf(page, id))!;
  expect([end.panX - start.panX, end.panY - start.panY]).toEqual([-12, 30]);
});

test('Ctrl+0 fits, Ctrl+1 shows actual pixels, Ctrl+= and Ctrl+- step presets', async ({
  page,
}) => {
  const id = await openMeasured(page, 400, 300);
  expect((await viewportOf(page, id))?.zoom).toBe(1);
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).toHaveText('100\u2009%');

  await page.keyboard.press('Control+0');
  const expectedFit = await page.evaluate(async (docId) => {
    const state = (await import(
      '/src/app/canvas/viewportState.ts' as string
    )) as ViewportStateModule;
    const v = state.getViewport(docId)!;
    return state.fitViewport(v, { width: 400, height: 300 });
  }, id);
  const fitted = (await viewportOf(page, id))!;
  expect(fitted.zoom).toBeGreaterThan(1);
  expect(fitted).toEqual(expectedFit);
  // The document is centred with the fit margin on its limiting side.
  const margin = Math.min(
    (fitted.canvasWidth - 400 * fitted.zoom) / 2,
    (fitted.canvasHeight - 300 * fitted.zoom) / 2,
  );
  expect(margin).toBeCloseTo(16, 0);
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).not.toHaveText(
    '100\u2009%',
  );

  await page.keyboard.press('Control+1');
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1);
  const actual = (await viewportOf(page, id))!;
  expect(actual.panX).toBe(Math.round((actual.canvasWidth - 400) / 2));
  expect(actual.panY).toBe(Math.round((actual.canvasHeight - 300) / 2));

  await page.keyboard.press('Control+=');
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBe(1.5);
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).toHaveText('150\u2009%');
  await page.keyboard.press('Control+-');
  await page.keyboard.press('Control+-');
  await expect.poll(async () => (await viewportOf(page, id))?.zoom).toBeCloseTo(2 / 3, 12);
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).toHaveText('66.67\u2009%');
});

test('large documents open fitted and each tab keeps its own view', async ({ page }) => {
  const large = await openMeasured(page, 6000, 4000);
  const fitted = (await viewportOf(page, large))!;
  expect(fitted.zoom).toBeLessThan(1);
  await page.keyboard.press('Control+1');
  await expect.poll(async () => (await viewportOf(page, large))?.zoom).toBe(1);

  const small = await openMeasured(page, 100, 100);
  expect((await viewportOf(page, small))?.zoom).toBe(1);
  await page.keyboard.press('Control+=');
  await expect.poll(async () => (await viewportOf(page, small))?.zoom).toBe(1.5);

  await page.evaluate(async (docId) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    documents.activateDocument(docId);
  }, large);
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).toHaveText('100\u2009%');
  expect((await viewportOf(page, small))?.zoom).toBe(1.5);
});

test('zoom menu items are disabled without a document', async ({ page }) => {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View', exact: true }).click();
  for (const label of ['Zoom In', 'Zoom Out', 'Fit on Screen', 'Actual Pixels']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`^${label}`) })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  }
  await page.keyboard.press('Escape');
  // The shortcuts are claimed but do nothing.
  await page.keyboard.press('Control+0');
  await expect(page.locator('[data-slot="status"] [data-cell="zoom"]')).toHaveText('—');
});
