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
/** Screen px per document px in the test view. */
const ZOOM = 10;
const PAN = 40;

interface Point {
  x: number;
  y: number;
}

/** Opens a W×H document with one pixel layer filled with `fill` (RGBA) at 1000 %. */
async function openFixture(page: Page, fill: number[] = [0, 0, 0, 0]): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, rgba }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'paint-fixture',
        name: 'Paint',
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
        name: 'Paint',
        filePath: 'C:/paint.pvs',
        buffers: new Map([['buf-layer', pixels]]),
      });
    },
    { w: W, h: H, rgba: fill },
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

/** A mouse stroke through document points. */
async function mouseStroke(page: Page, id: string, points: Point[]) {
  const client = await Promise.all(points.map((p) => clientPoint(page, id, p.x, p.y)));
  await page.mouse.move(client[0]!.x, client[0]!.y);
  await page.mouse.down();
  for (const p of client.slice(1)) await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.mouse.up();
}

/** A synthetic pen stroke (PointerEvents with pointerType 'pen') at a constant pressure. */
async function penStroke(page: Page, id: string, from: Point, to: Point, pressure: number) {
  const a = await clientPoint(page, id, from.x, from.y);
  const b = await clientPoint(page, id, to.x, to.y);
  await page.evaluate(
    ({ start, end, p }) => {
      const canvas = document.querySelector('[data-slot="canvas-surface"]')!;
      const fire = (type: string, x: number, y: number, buttons: number, pressure: number) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            // Id 1 is the always-present primary pointer, so pointer capture accepts it.
            pointerId: 1,
            pointerType: 'pen',
            isPrimary: true,
            clientX: x,
            clientY: y,
            button: type === 'pointermove' ? -1 : 0,
            buttons,
            pressure,
          }),
        );
      fire('pointerdown', start.x, start.y, 1, p);
      const steps = 20;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        fire('pointermove', start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t, 1, p);
      }
      fire('pointerup', end.x, end.y, 0, 0);
    },
    { start: a, end: b, p: pressure },
  );
}

/** The layer's straight RGBA from the store, plus whether history can undo. */
async function layerPixels(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return [...store.getAppStore().getState().bufferStore.get('buf-layer')!];
  });
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    await history.historySettled();
  });
}

async function canUndo(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.canUndo;
  });
}

async function setOptions(page: Page, toolId: string, options: Record<string, number | boolean>) {
  await page.evaluate(
    async ({ tool, values }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      for (const [key, value] of Object.entries(values)) registry.setToolOption(tool, key, value);
    },
    { tool: toolId, values: options },
  );
}

async function setForeground(page: Page, hex: string) {
  await page.evaluate(async (fg) => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const app = store.getAppStore();
    app.setState({ colors: { ...app.getState().colors, fg } });
  }, hex);
}

function pixel(pixels: number[], x: number, y: number): number[] {
  const i = (y * W + x) * 4;
  return pixels.slice(i, i + 4);
}

/** Painted (alpha > 0) rows in column x. */
function paintedHeight(pixels: number[], x: number): number {
  let n = 0;
  for (let y = 0; y < H; y++) if (pixel(pixels, x, y)[3]! > 0) n++;
  return n;
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Brush and Eraser', () => {
  test('B and E select the tools with size, hardness, opacity, flow and pressure options', async ({
    page,
  }) => {
    await openFixture(page);
    const bar = page.locator('[data-slot="options"]');
    await page.keyboard.press('b');
    await expect(bar).toHaveAttribute('data-tool', 'brush');
    for (const name of ['Size', 'Hardness', 'Opacity', 'Flow']) {
      await expect(bar.getByRole('spinbutton', { name, exact: true })).toBeVisible();
    }
    await expect(bar.getByRole('switch', { name: 'Pressure Size' })).toBeVisible();
    await expect(bar.getByRole('switch', { name: 'Pressure Opacity' })).toBeVisible();
    await page.keyboard.press('e');
    await expect(bar).toHaveAttribute('data-tool', 'eraser');
  });

  test('shape presets paint distinct footprints and undo as one stroke', async ({ page }) => {
    const id = await openFixture(page);
    const bar = page.locator('[data-slot="options"]');
    const shape = bar.getByRole('combobox', { name: 'Shape' });
    const hardness = bar.getByRole('spinbutton', { name: 'Hardness' });
    await page.keyboard.press('b');
    await setOptions(page, 'brush', { size: 12, hardness: 24 });
    await expect(shape).toHaveValue('round');
    await expect(hardness).toHaveValue('24');
    const before = await layerPixels(page);

    for (const preset of ['Soft Round', 'Hard Round', 'Square']) {
      await shape.selectOption({ label: preset });
      await expect(hardness).toBeHidden();
      await mouseStroke(page, id, [{ x: 10.5, y: 10.5 }]);
      const pixels = await layerPixels(page);
      expect(pixel(pixels, 10, 10)[3]).toBe(255);
      expect(pixel(pixels, 14, 10)[3]).toBe(preset === 'Soft Round' ? 189 : 255);
      expect(pixel(pixels, 15, 15)[3]).toBe(preset === 'Square' ? 255 : 0);
      await settled(page);
      await page.keyboard.press('Control+z');
      expect(await layerPixels(page)).toEqual(before);
      expect(await canUndo(page)).toBe(false);
      await expect(shape.locator('option:checked')).toHaveText(preset);
    }

    await page.keyboard.press('e');
    await expect(shape).toHaveValue('square');
    await expect(bar.getByRole('spinbutton', { name: 'Size' })).toHaveValue('30');
    await shape.selectOption({ label: 'Round' });
    await expect(hardness).toHaveValue('100');
    await page.locator('button[data-tool="brush"]').click();
    await expect(shape).toHaveValue('round');
    await expect(hardness).toHaveValue('24');
  });

  test('the Eraser uses the shared square footprint', async ({ page }) => {
    const id = await openFixture(page, [150, 20, 50, 255]);
    const shape = page.getByRole('combobox', { name: 'Shape' });
    await page.keyboard.press('b');
    await shape.selectOption({ label: 'Square' });
    await page.locator('button[data-tool="eraser"]').click();
    await expect(shape).toHaveValue('square');
    await setOptions(page, 'eraser', { size: 12 });
    const before = await layerPixels(page);
    await mouseStroke(page, id, [{ x: 10.5, y: 10.5 }]);
    const after = await layerPixels(page);
    expect(pixel(after, 15, 15)[3]).toBe(0);
    expect(pixel(after, 16, 15)[3]).toBe(255);
    await settled(page);
    await page.keyboard.press('Control+z');
    expect(await layerPixels(page)).toEqual(before);
    expect(await canUndo(page)).toBe(false);
  });

  test('pen pressure changes the dab size only when pressure → size is on', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('b');
    await setOptions(page, 'brush', { size: 12, pressureSize: true });

    const widthAt = async (pressure: number) => {
      await penStroke(page, id, { x: 4, y: 15 }, { x: 36, y: 15 }, pressure);
      const height = paintedHeight(await layerPixels(page), 20);
      await settled(page);
      await page.keyboard.press('Control+z');
      expect(paintedHeight(await layerPixels(page), 20)).toBe(0);
      return height;
    };

    const full = await widthAt(1);
    const light = await widthAt(0.25);
    expect(full).toBeGreaterThanOrEqual(11);
    expect(light).toBeLessThanOrEqual(5);
    expect(light).toBeGreaterThan(0);

    await setOptions(page, 'brush', { pressureSize: false });
    expect(await widthAt(0.25)).toBe(full);
  });

  test('a mouse stroke paints the foreground colour and previews before it ends', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await setForeground(page, '#3366cc');
    await page.keyboard.press('b');
    await setOptions(page, 'brush', { size: 6 });

    const start = await clientPoint(page, id, 5, 10);
    const end = await clientPoint(page, id, 30, 10);
    // Frames are drawn only by flush() from here on, so the readback sees a fresh frame.
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 8 });
    // Mid-stroke: the store is untouched but the canvas already shows the paint.
    expect(pixel(await layerPixels(page), 20, 10)).toEqual([0, 0, 0, 0]);
    const onScreen = await page.evaluate(
      ({ x, y }) => {
        const probe = window.__pvCanvas!;
        probe.flush();
        const canvas = probe.canvas;
        const gl = canvas.getContext('webgl2')!;
        const rect = canvas.getBoundingClientRect();
        const dpr = canvas.width / rect.width;
        const px = Math.round((x - rect.left) * dpr);
        const py = canvas.height - 1 - Math.round((y - rect.top) * dpr);
        const out = new Uint8Array(4);
        gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
        return [...out];
      },
      await clientPoint(page, id, 20.5, 10.5),
    );
    expect(onScreen).toEqual([0x33, 0x66, 0xcc, 255]);
    await page.mouse.up();

    const pixels = await layerPixels(page);
    expect(pixel(pixels, 20, 10)).toEqual([0x33, 0x66, 0xcc, 255]);
    expect(pixel(pixels, 20, 20)).toEqual([0, 0, 0, 0]);
  });

  test('the eraser makes pixels transparent', async ({ page }) => {
    const id = await openFixture(page, [200, 40, 10, 255]);
    await page.keyboard.press('e');
    await setOptions(page, 'eraser', { size: 8 });
    await mouseStroke(page, id, [
      { x: 5, y: 15 },
      { x: 35, y: 15 },
    ]);
    const pixels = await layerPixels(page);
    expect(pixel(pixels, 20, 15)[3]).toBe(0);
    expect(pixel(pixels, 20, 2)).toEqual([200, 40, 10, 255]);
  });

  test('undo restores pixel-identical content and redo re-applies the stroke', async ({ page }) => {
    const id = await openFixture(page, [10, 120, 230, 128]);
    await page.keyboard.press('b');
    await setOptions(page, 'brush', { size: 9, hardness: 30, opacity: 70 });
    const before = await layerPixels(page);
    await mouseStroke(page, id, [
      { x: 3, y: 4 },
      { x: 30, y: 20 },
      { x: 12, y: 26 },
    ]);
    const after = await layerPixels(page);
    expect(after).not.toEqual(before);
    await settled(page);

    await page.keyboard.press('Control+z');
    expect(await layerPixels(page)).toEqual(before);
    expect(await canUndo(page)).toBe(false);
    await page.keyboard.press('Control+Shift+z');
    expect(await layerPixels(page)).toEqual(after);
  });

  test('the status bar HISTORY count follows a stroke once it is recorded', async ({ page }) => {
    const id = await openFixture(page);
    const history = page.locator('[data-slot="status"] [data-cell="history"]');
    await expect(history).toHaveText('HISTORY 00/50');
    await page.keyboard.press('b');
    await mouseStroke(page, id, [
      { x: 5, y: 10 },
      { x: 30, y: 10 },
    ]);
    await settled(page);
    await expect(history).toHaveText('HISTORY 01/50');
    await page.keyboard.press('Control+z');
    await expect(history).toHaveText('HISTORY 00/50');
  });

  test('a locked layer is not modified', async ({ page }) => {
    const id = await openFixture(page, [255, 255, 255, 255]);
    await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const app = store.getAppStore();
      const state = app.getState();
      const docId = state.activeDocumentId!;
      const entry = state.documents[docId]!;
      const layers = entry.doc.layers.map((l) => ({ ...l, locked: true }));
      app.setState({
        documents: { ...state.documents, [docId]: { ...entry, doc: { ...entry.doc, layers } } },
      });
    });
    const before = await layerPixels(page);
    await page.keyboard.press('b');
    await mouseStroke(page, id, [
      { x: 5, y: 5 },
      { x: 30, y: 25 },
    ]);
    await settled(page);
    expect(await layerPixels(page)).toEqual(before);
    expect(await canUndo(page)).toBe(false);
  });

  test('[ and ] step the size option', async ({ page }) => {
    await openFixture(page);
    await page.keyboard.press('b');
    const size = page.locator('[data-slot="options"]').getByRole('spinbutton', { name: 'Size' });
    await expect(size).toHaveValue(/^30/);
    await page.keyboard.press(']');
    await expect(size).toHaveValue(/^40/);
    await page.keyboard.press(']');
    await expect(size).toHaveValue(/^50/);
    await page.keyboard.press('[');
    await page.keyboard.press('[');
    await page.keyboard.press('[');
    await expect(size).toHaveValue(/^20/);
    await page.keyboard.press('e');
    await page.keyboard.press('[');
    await expect(size).toHaveValue(/^20/);
    const sizes = await page.evaluate(async () => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      return [registry.getToolOptions('brush').size, registry.getToolOptions('eraser').size];
    });
    expect(sizes).toEqual([20, 20]);
  });
});
