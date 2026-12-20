import { expect, test, type Page } from '@playwright/test';

// Tool snapping (PRD §2.7): Move, Free Transform, Marquee, Crop and Gradient drags snap to a
// guide within 6 screen px, ignore one 7 px away, honour View > Snap, and show the hit target as
// a transient dashed line through the guides overlay pass.

interface Modules {
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  guides: typeof import('../../src/state/actions/guides.ts');
  history: typeof import('../../src/state/actions/history.ts');
  transform: typeof import('../../src/state/actions/transform.ts');
  viewState: typeof import('../../src/app/canvas/viewportState.ts');
  guidePass: typeof import('../../src/render/passes/guides.pass.ts');
  cropPass: typeof import('../../src/render/passes/crop.pass.ts');
}

interface TestWindow {
  __m608: Modules;
  __pvCanvas: { canvas: HTMLCanvasElement; flush(): boolean };
}

const DOC_W = 200;
const DOC_H = 150;
const PAN_X = 40;
const PAN_Y = 30;
const GUIDE_X = 120;

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const load = async <T>(url: string) => (await import(url)) as T;
    const modules: Modules = {
      store: await load('/src/state/store.ts'),
      documents: await load('/src/state/actions/documents.ts'),
      guides: await load('/src/state/actions/guides.ts'),
      history: await load('/src/state/actions/history.ts'),
      transform: await load('/src/state/actions/transform.ts'),
      viewState: await load('/src/app/canvas/viewportState.ts'),
      guidePass: await load('/src/render/passes/guides.pass.ts'),
      cropPass: await load('/src/render/passes/crop.pass.ts'),
    };
    (window as unknown as TestWindow).__m608 = modules;
  });
});

/** Opens a white document at 100 %, its origin at device (PAN_X, PAN_Y), with one vertical guide. */
async function openDocument(page: Page): Promise<string> {
  const id = await page.evaluate(
    ({ w, h }) =>
      (window as unknown as TestWindow).__m608.documents.newDocument({
        name: 'Snapping',
        width: w,
        height: h,
        background: 'white',
      }),
    { w: DOC_W, h: DOC_H },
  );
  await expect
    .poll(() =>
      page.evaluate(
        (docId) =>
          (window as unknown as TestWindow).__m608.viewState.getViewport(docId) !== undefined,
        id,
      ),
    )
    .toBe(true);
  await page.evaluate(
    ({ docId, x, y }) => {
      const { viewState } = (window as unknown as TestWindow).__m608;
      const current = viewState.getViewport(docId)!;
      viewState.setViewport(docId, Object.freeze({ ...current, zoom: 1, panX: x, panY: y }));
    },
    { docId: id, x: PAN_X, y: PAN_Y },
  );
  await page.evaluate(
    (x) => (window as unknown as TestWindow).__m608.guides.createGuide('x', x),
    GUIDE_X,
  );
  return id;
}

function surface(page: Page) {
  return page.locator('[data-slot="canvas-surface"]');
}

async function surfaceBox(page: Page) {
  const box = await surface(page).boundingBox();
  if (!box) throw new Error('canvas surface not visible');
  return box;
}

/** Client point of document point (x, y) at the test view (100 %, DPR 1). */
async function clientOf(page: Page, x: number, y: number) {
  const box = await surfaceBox(page);
  return { x: box.x + PAN_X + x, y: box.y + PAN_Y + y };
}

async function pressShortcut(page: Page, keys: string) {
  await surface(page).focus();
  await page.keyboard.press(keys);
}

/** Starts a drag and moves to its end, intentionally leaving the button pressed. */
async function dragHeld(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await dragHeld(page, from, to);
  await page.mouse.up();
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    await (window as unknown as TestWindow).__m608.history.historySettled();
  });
}

async function undo(page: Page) {
  await settled(page);
  await pressShortcut(page, 'Control+z');
  await settled(page);
}

async function snapOff(page: Page) {
  await pressShortcut(page, 'Control+Shift+;');
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as TestWindow).__m608.store.getAppStore().getState().ui.snap,
      ),
    )
    .toBe(false);
}

async function snapLines(page: Page) {
  return page.evaluate(() =>
    (window as unknown as TestWindow).__m608.guidePass.getSnapLines().map((line) => ({ ...line })),
  );
}

async function expectGuideSnapLine(page: Page) {
  await expect.poll(() => snapLines(page)).toContainEqual({ axis: 'x', position: GUIDE_X });
}

async function activeDocumentSnapshot(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m608.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = entry.doc.layers[0]!;
    return {
      offsetX: layer.kind === 'pixel' ? layer.offsetX : null,
      selectionBounds: entry.doc.selection?.bounds ?? null,
      bufferId: layer.kind === 'pixel' ? layer.buffer : null,
    };
  });
}

/**
 * Counts dark pixels of the transient dashed vertical line inside the document. The buffer copies
 * force a frame in this task so the WebGL readback is valid.
 */
async function darkPixelsOnColumn(page: Page, column: number, y0: number, height: number) {
  return page.evaluate(
    ({ x, y, h }) => {
      const w = window as unknown as TestWindow;
      const store = w.__m608.store.getAppStore();
      const buffers = [...store.getState().bufferStore].map(
        ([key, value]) => [key, value.slice()] as const,
      );
      store.setState({ bufferStore: new Map(buffers) });
      const probe = w.__pvCanvas;
      if (!probe.flush()) throw new Error('no frame drawn');
      const { canvas } = probe;
      const gl = canvas.getContext('webgl2')!;
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let dark = 0;
      for (let row = y; row < y + h; row++) {
        const i = ((canvas.height - 1 - row) * canvas.width + x) * 4;
        if (pixels[i + 3] === 255 && pixels[i]! < 128) dark++;
      }
      return dark;
    },
    { x: column, y: y0, h: height },
  );
}

test('Move snaps a dragged layer to a guide and draws the transient snap line', async ({
  page,
}) => {
  await openDocument(page);
  // Hide the persistent guide so the pixels counted below can only be the transient snap line.
  await page.evaluate(() =>
    (window as unknown as TestWindow).__m608.guidePass.setGuidesVisible(false),
  );
  await pressShortcut(page, 'v');

  const start = await clientOf(page, 50, 50);
  const within = await clientOf(page, 64, 50);
  await dragHeld(page, start, within);
  await expectGuideSnapLine(page);
  expect(await darkPixelsOnColumn(page, PAN_X + GUIDE_X, PAN_Y, DOC_H)).toBeGreaterThan(5);
  await page.mouse.up();
  expect((await activeDocumentSnapshot(page)).offsetX).toBe(20);
  await undo(page);
  expect((await activeDocumentSnapshot(page)).offsetX).toBe(0);

  // One pixel farther away: no snap, so the layer moves by just the drag delta.
  await drag(page, start, await clientOf(page, 63, 50));
  expect((await activeDocumentSnapshot(page)).offsetX).toBe(13);
  await undo(page);

  await snapOff(page);
  await drag(page, start, within);
  expect((await activeDocumentSnapshot(page)).offsetX).toBe(14);
});

test('Free Transform snaps a moved transform box to a guide', async ({ page }) => {
  await openDocument(page);

  const fields = async () =>
    page.evaluate(
      () => (window as unknown as TestWindow).__m608.transform.transformState()?.fields ?? null,
    );
  const cancel = async () => {
    await pressShortcut(page, 'Escape');
    await expect.poll(fields).toBeNull();
  };
  const dragBox = async (endX: number) => {
    await pressShortcut(page, 'Control+t');
    const start = await clientOf(page, 100, 75);
    await drag(page, start, await clientOf(page, endX, 75));
    return (await fields())!;
  };

  await pressShortcut(page, 'Control+t');
  const start = await clientOf(page, 100, 75);
  await dragHeld(page, start, await clientOf(page, 114, 75));
  await expectGuideSnapLine(page);
  await page.mouse.up();
  expect((await fields())!.x).toBeCloseTo(120, 10);
  await cancel();

  expect((await dragBox(113))!.x).toBeCloseTo(113, 10);
  await cancel();

  await snapOff(page);
  expect((await dragBox(114))!.x).toBeCloseTo(114, 10);
  await cancel();
});

test('Rectangular Marquee snaps the dragged edge to a guide', async ({ page }) => {
  await openDocument(page);
  await pressShortcut(page, 'm');

  const start = await clientOf(page, 20, 20);
  await dragHeld(page, start, await clientOf(page, 114, 40));
  await expectGuideSnapLine(page);
  await page.mouse.up();
  expect((await activeDocumentSnapshot(page)).selectionBounds).toEqual({
    x: 20,
    y: 20,
    width: 100,
    height: 20,
  });
  await undo(page);

  await drag(page, start, await clientOf(page, 113, 40));
  expect((await activeDocumentSnapshot(page)).selectionBounds).toEqual({
    x: 20,
    y: 20,
    width: 93,
    height: 20,
  });
  await undo(page);

  await snapOff(page);
  await drag(page, start, await clientOf(page, 114, 40));
  expect((await activeDocumentSnapshot(page)).selectionBounds).toEqual({
    x: 20,
    y: 20,
    width: 94,
    height: 20,
  });
});

test('Crop snaps the dragged rectangle edge to a guide', async ({ page }) => {
  await openDocument(page);
  await pressShortcut(page, 'c');

  const cropRect = async () =>
    page.evaluate(
      () => (window as unknown as TestWindow).__m608.cropPass.getCropPreview()?.rect ?? null,
    );
  const resetCrop = async () => {
    await pressShortcut(page, 'Escape');
    await expect.poll(cropRect).toEqual({ x: 0, y: 0, width: DOC_W, height: DOC_H });
  };

  const start = await clientOf(page, 20, 20);
  await dragHeld(page, start, await clientOf(page, 114, 40));
  await expectGuideSnapLine(page);
  await page.mouse.up();
  expect(await cropRect()).toEqual({ x: 20, y: 20, width: 100, height: 20 });
  await resetCrop();

  await drag(page, start, await clientOf(page, 113, 40));
  expect(await cropRect()).toEqual({ x: 20, y: 20, width: 93, height: 20 });
  await resetCrop();

  await snapOff(page);
  await drag(page, start, await clientOf(page, 114, 40));
  expect(await cropRect()).toEqual({ x: 20, y: 20, width: 94, height: 20 });
});

test('Gradient snaps its dragged endpoint to a guide', async ({ page }) => {
  await openDocument(page);
  await pressShortcut(page, 'g');

  const pixelRed = async (x: number, y: number) =>
    page.evaluate(
      ({ px, py, w }) => {
        const state = (window as unknown as TestWindow).__m608.store.getAppStore().getState();
        const entry = state.documents[state.activeDocumentId!]!;
        const layer = entry.doc.layers[0]!;
        if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
        return state.bufferStore.get(layer.buffer)![(py * w + px) * 4]!;
      },
      { px: x, py: y, w: DOC_W },
    );
  const dragGradient = async (endX: number) => {
    await drag(page, await clientOf(page, 20, 20), await clientOf(page, endX, 20));
    await settled(page);
  };

  await dragHeld(page, await clientOf(page, 20, 20), await clientOf(page, 114, 20));
  await expectGuideSnapLine(page);
  await page.mouse.up();
  await settled(page);
  // At document x = 113 a black→white ramp ending at x = 120 is still a dark grey; a ramp
  // ending at 113/114 is already (nearly) white there.
  expect(await pixelRed(113, 20)).toBeLessThan(245);
  await undo(page);

  await dragGradient(113);
  expect(await pixelRed(113, 20)).toBe(255);
  await undo(page);

  await snapOff(page);
  await dragGradient(114);
  expect(await pixelRed(113, 20)).toBeGreaterThan(250);
});
