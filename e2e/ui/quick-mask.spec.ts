import { expect, test, type Page } from '@playwright/test';

// Quick Mask (PRD §2.6): Q enters and leaves it, the red overlay shows unselected areas on the
// canvas only, Brush/Eraser, the Gradient and the selection commands edit the selection, and
// every step is undoable without marking the document unsaved. The page imports the app's own modules from the dev server.
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type SelectionActions = typeof import('../../src/state/actions/selection.ts');
type SelectionCore = typeof import('../../src/core/selection/selection.ts');
type RendererModule = typeof import('../../src/render/renderer.ts');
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
const GREY = [100, 100, 100, 255];

interface Point {
  x: number;
  y: number;
}

/** Opens a W×H document with one solid grey pixel layer at 1000 % and returns its id. */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, grey }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'quick-mask-fixture',
        name: 'Quick Mask',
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
      for (let i = 0; i < w * h; i++) pixels.set(grey, i * 4);
      return documents.openLoadedDocument({
        doc,
        name: 'Quick Mask',
        filePath: 'C:/quick-mask.pvs',
        buffers: new Map([['buf-layer', pixels]]),
      });
    },
    { w: W, h: H, grey: GREY },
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

async function mouseDrag(page: Page, id: string, points: Point[]) {
  const client = await Promise.all(points.map((p) => clientPoint(page, id, p.x, p.y)));
  await page.mouse.move(client[0]!.x, client[0]!.y);
  await page.mouse.down();
  for (const p of client.slice(1)) await page.mouse.move(p.x, p.y, { steps: 5 });
  await page.mouse.up();
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    await history.historySettled();
  });
}

async function undo(page: Page) {
  await settled(page);
  await page.evaluate(async () => {
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    history.undo();
    await history.historySettled();
  });
}

async function setBrush(page: Page, toolId: string, size: number) {
  await page.evaluate(
    async ({ tool, value }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption(tool, 'size', value);
      registry.setToolOption(tool, 'hardness', 100);
    },
    { tool: toolId, value: size },
  );
}

async function setForeground(page: Page, hex: string) {
  await page.evaluate(async (fg) => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const app = store.getAppStore();
    app.setState({ colors: { ...app.getState().colors, fg } });
  }, hex);
}

/** Quick Mask state, selection coverage at `points`, the undo label and the dirty flag. */
async function state(page: Page, points: Point[]) {
  await settled(page);
  return page.evaluate(
    async ({ pts, w }) => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActions;
      const app = store.getAppStore();
      const s = app.getState();
      const entry = s.documents[s.activeDocumentId!]!;
      const selection = entry.doc.selection;
      const mask = actions.quickMaskAlpha(app);
      return {
        quickMask: actions.isQuickMask(app),
        selection: selection ? pts.map((p) => selection.alpha[p.y * w + p.x]) : null,
        mask: mask ? pts.map((p) => mask[p.y * w + p.x]) : null,
        undoLabel: entry.history.undoLabel,
        dirty: entry.dirty,
      };
    },
    { pts: points, w: W },
  );
}

/** The active document's composite from a headless GPU renderer, straight RGBA8. */
async function gpuComposite(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const { Renderer } = (await import('/src/render/renderer.ts' as string)) as RendererModule;
    const s = store.getAppStore().getState();
    const renderer = new Renderer({ passes: [] });
    try {
      renderer.attach(document.createElement('canvas'));
      renderer.setDocument(s.documents[s.activeDocumentId!]!.doc, s.bufferStore);
      return Array.from(renderer.readComposite());
    } finally {
      renderer.dispose();
    }
  });
}

/** The on-screen canvas colour at the centre of document pixel (x, y), drawn now. */
async function screenPixel(page: Page, id: string, x: number, y: number): Promise<number[]> {
  const client = await clientPoint(page, id, x + 0.5, y + 0.5);
  return page.evaluate(
    async ({ cx, cy }) => {
      // A frame is only drawn when something changed: replace the buffer array (same bytes).
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const app = store.getAppStore();
      const buffers = new Map(app.getState().bufferStore);
      buffers.set('buf-layer', buffers.get('buf-layer')!.slice());
      app.setState({ bufferStore: buffers });
      const probe = window.__pvCanvas!;
      probe.flush();
      const canvas = probe.canvas;
      const gl = canvas.getContext('webgl2')!;
      const rect = canvas.getBoundingClientRect();
      const dpr = canvas.width / rect.width;
      const px = Math.round((cx - rect.left) * dpr);
      const py = canvas.height - 1 - Math.round((cy - rect.top) * dpr);
      const out = new Uint8Array(4);
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return [...out];
    },
    { cx: client.x, cy: client.y },
  );
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const saveCell = (page: Page) => page.locator('[data-cell="save"]');

/** Red-tinted: the 50 % red overlay over the grey layer. */
function isRedTinted([r, g, b]: number[]): boolean {
  return r! > g! + 60 && Math.abs(g! - b!) <= 3;
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
  // Frames are drawn on demand by the probe, not by animation frames.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
});

test('Q paints a selection in Quick Mask; the overlay stays off the composite', async ({
  page,
}) => {
  const id = await openFixture(page);
  const inside = { x: 20, y: 15 };
  const crossed = { x: 10, y: 15 };
  const outside = { x: 20, y: 3 };
  const corner = { x: 0, y: 0 };
  const points = [inside, crossed, outside, corner];
  const composite = await gpuComposite(page);
  expect(await screenPixel(page, id, outside.x, outside.y)).toEqual(GREY);

  // Enter with no selection: everything is masked, so every pixel is tinted red.
  await surface(page).focus();
  await page.keyboard.press('q');
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    selection: null,
    mask: [0, 0, 0, 0],
    dirty: false,
  });
  expect(isRedTinted(await screenPixel(page, id, outside.x, outside.y))).toBe(true);
  expect(isRedTinted(await screenPixel(page, id, inside.x, inside.y))).toBe(true);

  // Paint white across row 15: it becomes selected and loses the tint.
  await setForeground(page, '#ffffff');
  await page.keyboard.press('b');
  await setBrush(page, 'brush', 6);
  await mouseDrag(page, id, [
    { x: 5, y: 15 },
    { x: 35, y: 15 },
  ]);
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    mask: [255, 255, 0, 0],
    undoLabel: 'Brush',
    dirty: false,
  });
  expect(await screenPixel(page, id, inside.x, inside.y)).toEqual(GREY);
  expect(isRedTinted(await screenPixel(page, id, outside.x, outside.y))).toBe(true);
  // The overlay is never part of the composite (readbacks, export).
  expect(await gpuComposite(page)).toEqual(composite);

  // Paint black down column 10: removed from the selection again.
  await setForeground(page, '#000000');
  await mouseDrag(page, id, [
    { x: 10, y: 8 },
    { x: 10, y: 22 },
  ]);
  expect((await state(page, points)).mask).toEqual([255, 0, 0, 0]);

  // Leave: the buffer becomes the selection, the overlay goes, the document stays saved.
  await page.keyboard.press('q');
  expect(await state(page, points)).toMatchObject({
    quickMask: false,
    selection: [255, 0, 0, 0],
    mask: null,
    undoLabel: 'Quick Mask',
    dirty: false,
  });
  expect(await screenPixel(page, id, outside.x, outside.y)).toEqual(GREY);
  await expect(saveCell(page)).toHaveText('SAVED');

  // Each step undoes: leaving, the black stroke, the white stroke, entering.
  await undo(page);
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    selection: null,
    mask: [255, 0, 0, 0],
  });
  expect(isRedTinted(await screenPixel(page, id, outside.x, outside.y))).toBe(true);
  await undo(page);
  expect((await state(page, points)).mask).toEqual([255, 255, 0, 0]);
  await undo(page);
  expect((await state(page, points)).mask).toEqual([0, 0, 0, 0]);
  await undo(page);
  expect(await state(page, points)).toMatchObject({ quickMask: false, selection: null });
  expect(await screenPixel(page, id, outside.x, outside.y)).toEqual(GREY);
  expect(await gpuComposite(page)).toEqual(composite);
  await expect(saveCell(page)).toHaveText('SAVED');
});

test('Quick Mask starts from the selection, unclipped, and the eraser masks', async ({ page }) => {
  const id = await openFixture(page);
  const left = { x: 5, y: 15 };
  const right = { x: 30, y: 15 };
  // Select the left half.
  await page.evaluate(
    async ({ w, h }) => {
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActions;
      const core = (await import('/src/core/selection/selection.ts' as string)) as SelectionCore;
      const alpha = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) alpha.fill(255, y * w, y * w + w / 2);
      actions.setSelection(core.selectionFromAlpha(w, h, alpha));
    },
    { w: W, h: H },
  );
  await surface(page).focus();
  await page.keyboard.press('q');
  expect((await state(page, [left, right])).mask).toEqual([255, 0]);
  expect(isRedTinted(await screenPixel(page, id, right.x, right.y))).toBe(true);
  expect(await screenPixel(page, id, left.x, left.y)).toEqual(GREY);

  // White on the unselected half is not clipped by the selection being edited.
  await setForeground(page, '#ffffff');
  await page.keyboard.press('b');
  await setBrush(page, 'brush', 4);
  await mouseDrag(page, id, [
    { x: 30, y: 13 },
    { x: 30, y: 17 },
  ]);
  // The eraser paints black (masks) whatever the foreground colour.
  await page.keyboard.press('e');
  await setBrush(page, 'eraser', 4);
  await mouseDrag(page, id, [
    { x: 5, y: 13 },
    { x: 5, y: 17 },
  ]);
  expect((await state(page, [left, right])).mask).toEqual([0, 255]);

  // The menu shows the mode as a check item; choosing it leaves Quick Mask.
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Select', exact: true }).click();
  const item = page.locator('[data-item-id="select.quick-mask"]');
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await item.click();
  expect(await state(page, [left, right])).toMatchObject({
    quickMask: false,
    selection: [0, 255],
    dirty: false,
  });
});

test('Quick Mask is kept per document and dropped on close', async ({ page }) => {
  await openFixture(page);
  await surface(page).focus();
  await page.keyboard.press('q');
  const result = await page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    const actions = (await import('/src/state/actions/selection.ts' as string)) as SelectionActions;
    const app = store.getAppStore();
    const first = app.getState().activeDocumentId!;
    const second = documents.newDocument({
      name: 'Other',
      width: 10,
      height: 10,
      background: 'white',
    });
    const onSecond = actions.isQuickMask(app);
    documents.activateDocument(first);
    const backOnFirst = actions.isQuickMask(app);
    documents.closeDocument(first);
    documents.activateDocument(second);
    return { onSecond, backOnFirst, afterClose: actions.isQuickMask(app) };
  });
  expect(result).toEqual({ onSecond: false, backOnFirst: true, afterClose: false });
});

test('selection commands in Quick Mask edit the buffer and exit as the selection', async ({
  page,
}) => {
  const id = await openFixture(page);
  const inside = { x: 20, y: 15 };
  const outside = { x: 20, y: 3 };
  const points = [inside, outside];
  await surface(page).focus();
  await page.keyboard.press('q');

  // Select All: the buffer turns white, so nothing is tinted any more.
  await page.keyboard.press('Control+a');
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    selection: null,
    mask: [255, 255],
    undoLabel: 'Select All',
    dirty: false,
  });
  expect(await screenPixel(page, id, outside.x, outside.y)).toEqual(GREY);

  // Deselect: all black again.
  await page.keyboard.press('Control+d');
  expect(await state(page, points)).toMatchObject({ mask: [0, 0], undoLabel: 'Deselect' });
  expect(isRedTinted(await screenPixel(page, id, outside.x, outside.y))).toBe(true);

  // A marquee shape combines into the buffer.
  await page.keyboard.press('m');
  await mouseDrag(page, id, [
    { x: 15, y: 10 },
    { x: 25, y: 20 },
  ]);
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    selection: null,
    mask: [255, 0],
    undoLabel: 'Rectangular Marquee',
  });

  // Inverse inverts the buffer.
  await page.keyboard.press('Control+Shift+i');
  expect(await state(page, points)).toMatchObject({ mask: [0, 255], undoLabel: 'Inverse' });
  await undo(page);
  expect((await state(page, points)).mask).toEqual([255, 0]);

  // Select All, then leave: the whole canvas is selected and the document stays saved.
  await page.keyboard.press('Control+a');
  await page.keyboard.press('q');
  expect(await state(page, points)).toMatchObject({
    quickMask: false,
    selection: [255, 255],
    mask: null,
    undoLabel: 'Quick Mask',
    dirty: false,
  });
  await expect(saveCell(page)).toHaveText('SAVED');
});

test('the Gradient paints the Quick Mask and exits as a ramped selection', async ({ page }) => {
  const id = await openFixture(page);
  const points = [
    { x: 5, y: 15 },
    { x: 20, y: 15 },
    { x: 35, y: 15 },
  ];
  const composite = await gpuComposite(page);
  await surface(page).focus();
  await page.keyboard.press('q');
  // Default colours: black foreground to white background, left to right.
  await page.keyboard.press('g');
  await mouseDrag(page, id, [
    { x: 0, y: 15 },
    { x: 40, y: 15 },
  ]);
  const painted = await state(page, points);
  expect(painted).toMatchObject({ quickMask: true, undoLabel: 'Gradient', dirty: false });
  const [a, b, c] = painted.mask!;
  expect(a!).toBeLessThan(b!);
  expect(b!).toBeLessThan(c!);
  // The layer is untouched.
  expect(await gpuComposite(page)).toEqual(composite);

  await page.keyboard.press('q');
  expect(await state(page, points)).toMatchObject({
    quickMask: false,
    selection: [a, b, c],
    dirty: false,
  });
  await expect(saveCell(page)).toHaveText('SAVED');
});

test('Shift and Alt at drag start add to and subtract from the Quick Mask buffer', async ({
  page,
}) => {
  const id = await openFixture(page);
  const first = { x: 20, y: 15 };
  const second = { x: 5, y: 5 };
  const outside = { x: 35, y: 25 };
  const points = [first, second, outside];
  // No document selection: only the buffer can make Shift/Alt pick a mode.
  await surface(page).focus();
  await page.keyboard.press('q');
  await page.keyboard.press('m');
  await mouseDrag(page, id, [
    { x: 15, y: 10 },
    { x: 25, y: 20 },
  ]);
  expect(await state(page, points)).toMatchObject({ selection: null, mask: [255, 0, 0] });

  // Shift-drag adds the new rectangle to the buffer instead of replacing it.
  await page.keyboard.down('Shift');
  await mouseDrag(page, id, [
    { x: 2, y: 2 },
    { x: 9, y: 9 },
  ]);
  await page.keyboard.up('Shift');
  expect(await state(page, points)).toMatchObject({
    quickMask: true,
    selection: null,
    mask: [255, 255, 0],
    undoLabel: 'Rectangular Marquee',
  });

  // Alt-drag subtracts it from the buffer.
  await page.keyboard.down('Alt');
  await mouseDrag(page, id, [
    { x: 18, y: 12 },
    { x: 30, y: 28 },
  ]);
  await page.keyboard.up('Alt');
  expect(await state(page, points)).toMatchObject({ mask: [0, 255, 0] });
});
