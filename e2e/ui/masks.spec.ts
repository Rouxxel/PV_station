import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type Document = import('../../src/core/document/types.ts').Document;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
const ZOOM = 10;
const PAN = 40;
const RED = [220, 30, 20, 255];

interface Point {
  x: number;
  y: number;
}

/** Opens a W×H document with one opaque red pixel layer at 1000 %. */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, rgba }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'mask-fixture',
        name: 'Masks',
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
        name: 'Masks',
        filePath: 'C:/masks.pvs',
        buffers: new Map([['buf-layer', pixels]]),
      });
    },
    { w: W, h: H, rgba: RED },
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
  await expect(page.locator('[data-slot="canvas-surface"]')).toBeVisible();
  return id;
}

async function clientPoint(page: Page, id: string, x: number, y: number): Promise<Point> {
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
    { docId: id, px: x, py: y },
  );
}

async function mouseStroke(page: Page, id: string, points: Point[]) {
  const client = await Promise.all(points.map((p) => clientPoint(page, id, p.x, p.y)));
  await page.mouse.move(client[0]!.x, client[0]!.y);
  await page.mouse.down();
  for (const p of client.slice(1)) await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.mouse.up();
}

/**
 * On-screen RGBA at document pixel centres, read back in the same task as a fresh frame (the
 * canvas has no preserved drawing buffer). Frames are drawn only by `flush()` in these tests.
 */
async function screenPixels(page: Page, id: string, points: Point[]): Promise<number[][]> {
  const client = await Promise.all(points.map((p) => clientPoint(page, id, p.x + 0.5, p.y + 0.5)));
  return page.evaluate(async (targets) => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const probe = window.__pvCanvas!;
    if (!probe.flush()) {
      // Nothing changed since the last frame: replace a buffer array to force one.
      const app = store.getAppStore();
      const buffers = new Map(app.getState().bufferStore);
      buffers.set('buf-layer', buffers.get('buf-layer')!.slice());
      app.setState({ bufferStore: buffers });
      probe.flush();
    }
    const canvas = probe.canvas;
    const gl = canvas.getContext('webgl2')!;
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / rect.width;
    return targets.map(({ x, y }) => {
      const out = new Uint8Array(4);
      const px = Math.round((x - rect.left) * dpr);
      const py = canvas.height - 1 - Math.round((y - rect.top) * dpr);
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return [...out];
    });
  }, client);
}

interface LayerState {
  mask: { buffer: string; enabled: boolean } | null;
  maskPixels: number[] | null;
  layerPixels: number[];
}

async function layerState(page: Page): Promise<LayerState> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const layer = state.documents[state.activeDocumentId!]!.doc.layers[0]!;
    const mask = layer.mask;
    return {
      mask: mask ? { ...mask } : null,
      maskPixels: mask ? [...state.bufferStore.get(mask.buffer)!] : null,
      layerPixels: [...state.bufferStore.get('buf-layer')!],
    };
  });
}

const maskAt = (s: LayerState, x: number, y: number) => s.maskPixels![y * W + x];
const alphaAt = (s: LayerState, x: number, y: number) => s.layerPixels[(y * W + x) * 4 + 3];

async function settled(page: Page) {
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    await history.historySettled();
  });
}

async function undo(page: Page) {
  await settled(page);
  await page.keyboard.press('Control+z');
  await settled(page);
}

/** Runs Layer > Layer Mask > `item` (`item` = the id suffix, e.g. `reveal-all`). */
async function layerMaskMenu(page: Page, item: string) {
  const menubar = page.getByRole('menubar');
  await menubar.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Layer Mask' }).hover();
  await page.locator(`[data-item-id="layer.mask.${item}"]`).click();
}

async function setBrush(page: Page, tool: 'brush' | 'eraser', fg = '#000000') {
  await page.evaluate(
    async ({ toolId, colour }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const app = store.getAppStore();
      app.setState({ colors: { ...app.getState().colors, fg: colour } });
      for (const [key, value] of Object.entries({ size: 8, hardness: 100, opacity: 100 })) {
        registry.setToolOption(toolId, key, value);
      }
    },
    { toolId: tool, colour: fg },
  );
  await page.locator('[data-slot="canvas-surface"]').focus();
  await page.keyboard.press(tool === 'brush' ? 'b' : 'e');
}

const row = (page: Page) => page.locator('.layer-row[data-layer-id="layer"]');
const maskThumb = (page: Page) => row(page).locator('[data-part="mask"]');
const layerThumb = (page: Page) => row(page).locator('[data-part="layer"]');
const isGrey = (p: number[]) => p[0] === p[1] && p[1] === p[2];

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test('layer masks: add, paint, disable, mask view, invert, apply, delete, all undoable', async ({
  page,
}) => {
  const id = await openFixture(page);
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  const hidden = { x: 20, y: 15 };
  const kept = { x: 20, y: 2 };

  // Add: Reveal All gives a white mask, shown as a thumbnail and targeted for painting.
  await layerMaskMenu(page, 'reveal-all');
  let s = await layerState(page);
  expect(s.mask?.enabled).toBe(true);
  expect(s.maskPixels!.every((v) => v === 255)).toBe(true);
  await expect(maskThumb(page)).toBeVisible();
  await expect(maskThumb(page)).toHaveAttribute('data-targeted', '');

  // Clicking the thumbnails moves the target.
  await layerThumb(page).click();
  await expect(layerThumb(page)).toHaveAttribute('data-targeted', '');
  await expect(maskThumb(page)).not.toHaveAttribute('data-targeted', '');
  await maskThumb(page).click();
  await expect(maskThumb(page)).toHaveAttribute('data-targeted', '');

  // Paint black on the mask: the layer pixels stay, the composite hides them.
  await setBrush(page, 'brush', '#000000');
  await mouseStroke(page, id, [
    { x: 4, y: 15 },
    { x: 36, y: 15 },
  ]);
  await settled(page);
  s = await layerState(page);
  expect(maskAt(s, hidden.x, hidden.y)).toBe(0);
  expect(maskAt(s, kept.x, kept.y)).toBe(255);
  expect(alphaAt(s, hidden.x, hidden.y)).toBe(255);
  let [h, k] = await screenPixels(page, id, [hidden, kept]);
  expect(isGrey(h!)).toBe(true); // checkerboard shows through
  expect(k).toEqual(RED);

  // Disable (Shift-click): the pixels come back; undo re-enables.
  await maskThumb(page).click({ modifiers: ['Shift'] });
  await expect(maskThumb(page)).toHaveAttribute('data-disabled', '');
  expect((await layerState(page)).mask?.enabled).toBe(false);
  [h] = await screenPixels(page, id, [hidden]);
  expect(h).toEqual(RED);
  await undo(page);
  await expect(maskThumb(page)).not.toHaveAttribute('data-disabled', '');
  [h] = await screenPixels(page, id, [hidden]);
  expect(isGrey(h!)).toBe(true);

  // Alt-click: the canvas shows the mask alone as greyscale (no history step).
  await maskThumb(page).click({ modifiers: ['Alt'] });
  await page.keyboard.press('Escape'); // Alt alone may arm the menu bar
  await expect(maskThumb(page)).toHaveAttribute('data-mask-view', '');
  [h, k] = await screenPixels(page, id, [hidden, kept]);
  expect(h).toEqual([0, 0, 0, 255]);
  expect(k).toEqual([255, 255, 255, 255]);
  const view = await screenPixels(page, id, [
    { x: 0, y: 0 },
    { x: 10, y: 14 },
    { x: 39, y: 29 },
  ]);
  expect(view.every((p) => isGrey(p) && p[3] === 255)).toBe(true);
  await maskThumb(page).click({ modifiers: ['Alt'] });
  await page.keyboard.press('Escape');
  await expect(maskThumb(page)).not.toHaveAttribute('data-mask-view', '');
  [k] = await screenPixels(page, id, [kept]);
  expect(k).toEqual(RED);

  // Invert (Ctrl+I while the mask is targeted), then undo.
  await page.locator('[data-slot="canvas-surface"]').focus();
  await page.keyboard.press('Control+i');
  s = await layerState(page);
  expect(maskAt(s, hidden.x, hidden.y)).toBe(255);
  expect(maskAt(s, kept.x, kept.y)).toBe(0);
  [h, k] = await screenPixels(page, id, [hidden, kept]);
  expect(h).toEqual(RED);
  expect(isGrey(k!)).toBe(true);
  await undo(page);
  expect(maskAt(await layerState(page), hidden.x, hidden.y)).toBe(0);

  // Apply bakes the mask into the alpha and removes it; undo restores both.
  await layerMaskMenu(page, 'apply');
  s = await layerState(page);
  expect(s.mask).toBeNull();
  expect(alphaAt(s, hidden.x, hidden.y)).toBe(0);
  expect(alphaAt(s, kept.x, kept.y)).toBe(255);
  await expect(maskThumb(page)).toHaveCount(0);
  await undo(page);
  s = await layerState(page);
  expect(s.mask).not.toBeNull();
  expect(alphaAt(s, hidden.x, hidden.y)).toBe(255);
  expect(maskAt(s, hidden.x, hidden.y)).toBe(0);

  // Delete removes the mask and shows the pixels; undo brings it back.
  await layerMaskMenu(page, 'delete');
  expect((await layerState(page)).mask).toBeNull();
  [h] = await screenPixels(page, id, [hidden]);
  expect(h).toEqual(RED);
  await undo(page);
  expect(maskAt(await layerState(page), hidden.x, hidden.y)).toBe(0);

  // Undo the stroke (one step), then the add.
  await undo(page);
  s = await layerState(page);
  expect(s.maskPixels!.every((v) => v === 255)).toBe(true);
  await undo(page);
  expect((await layerState(page)).mask).toBeNull();
  await expect(maskThumb(page)).toHaveCount(0);
  [h] = await screenPixels(page, id, [hidden]);
  expect(h).toEqual(RED);
});

test('the eraser paints black on a mask and Hide All starts hidden', async ({ page }) => {
  const id = await openFixture(page);
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  await layerMaskMenu(page, 'reveal-all');
  await setBrush(page, 'eraser');
  await mouseStroke(page, id, [
    { x: 4, y: 15 },
    { x: 36, y: 15 },
  ]);
  await settled(page);
  const s = await layerState(page);
  expect(maskAt(s, 20, 15)).toBe(0);
  expect(maskAt(s, 20, 2)).toBe(255);
  expect(alphaAt(s, 20, 15)).toBe(255); // the layer itself is untouched

  await layerMaskMenu(page, 'delete');
  await layerMaskMenu(page, 'hide-all');
  expect((await layerState(page)).maskPixels!.every((v) => v === 0)).toBe(true);
  const [p] = await screenPixels(page, id, [{ x: 20, y: 2 }]);
  expect(isGrey(p!)).toBe(true);
  // From Selection stays disabled while there is no selection.
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Layer Mask' }).hover();
  await expect(page.locator('[data-item-id="layer.mask.from-selection"]')).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});
