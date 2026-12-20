import { expect, test, type Page } from '@playwright/test';

// Guides (PRD §2.7): dragged out of the rulers, moved and deleted by dragging, locked, hidden
// (on screen only, never in exports) and saved in `.pvs` projects (browser fallback of the native
// bridge: dialogs answered by `setDialogResponder`, files in the in-memory file system).

interface Modules {
  native: typeof import('../../src/io/native.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  guides: typeof import('../../src/state/actions/guides.ts');
  viewState: typeof import('../../src/app/canvas/viewportState.ts');
  fileActions: typeof import('../../src/io/fileActions.ts');
  codec: typeof import('../../src/io/imageCodec.ts');
}

interface TestWindow {
  __m607: Modules & { answers: (string | null)[] };
  __pvCanvas: { canvas: HTMLCanvasElement; flush(): boolean };
}

type Guide = import('../../src/core/document/types.ts').Guide;

/** Document 200 × 150 shown at 100 % with its origin at device (PAN_X, PAN_Y) of the canvas. */
const DOC_W = 200;
const DOC_H = 150;
const PAN_X = 40;
const PAN_Y = 30;

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const load = async <T>(url: string) => (await import(url)) as T;
    const modules: Modules = {
      native: await load('/src/io/native.ts'),
      store: await load('/src/state/store.ts'),
      documents: await load('/src/state/actions/documents.ts'),
      guides: await load('/src/state/actions/guides.ts'),
      viewState: await load('/src/app/canvas/viewportState.ts'),
      fileActions: await load('/src/io/fileActions.ts'),
      codec: await load('/src/io/imageCodec.ts'),
    };
    const hooks: TestWindow['__m607'] = { ...modules, answers: [] };
    (window as unknown as TestWindow).__m607 = hooks;
    modules.native.resetVirtualFileSystem();
    modules.native.setDialogResponder(() => hooks.answers.shift() ?? null);
  });
});

/** Opens a white document, shows the rulers and sets the view to 100 % at (PAN_X, PAN_Y). */
async function openDocument(page: Page): Promise<string> {
  const id = await page.evaluate(
    ({ w, h }) =>
      (window as unknown as TestWindow).__m607.documents.newDocument({
        name: 'Guides',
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
          (window as unknown as TestWindow).__m607.viewState.getViewport(docId) !== undefined,
        id,
      ),
    )
    .toBe(true);
  await pressShortcut(page, 'Control+r');
  await expect(page.locator('[data-slot="ruler-top-surface"]')).toBeVisible();
  // Showing the rulers resizes the canvas (and re-centres the view): wait for that first.
  await expect
    .poll(async () => {
      const box = await surfaceBox(page);
      return page.evaluate(
        ({ docId, w }) =>
          (window as unknown as TestWindow).__m607.viewState.getViewport(docId)!.canvasWidth === w,
        { docId: id, w: Math.round(box.width) },
      );
    })
    .toBe(true);
  await page.evaluate(
    ({ docId, x, y }) => {
      const { viewState } = (window as unknown as TestWindow).__m607;
      const current = viewState.getViewport(docId)!;
      viewState.setViewport(docId, Object.freeze({ ...current, zoom: 1, panX: x, panY: y }));
    },
    { docId: id, x: PAN_X, y: PAN_Y },
  );
  return id;
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('[data-slot="canvas-surface"]').focus();
  await page.keyboard.press(keys);
}

async function surfaceBox(page: Page) {
  const box = await page.locator('[data-slot="canvas-surface"]').boundingBox();
  if (!box) throw new Error('canvas surface not visible');
  return box;
}

/** Client point of document point (x, y) at the test view (100 %, DPR 1). */
async function clientOf(page: Page, x: number, y: number) {
  const box = await surfaceBox(page);
  return { x: box.x + PAN_X + x, y: box.y + PAN_Y + y };
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

async function rulerPoint(page: Page, orientation: 'top' | 'left') {
  const box = await page.locator(`[data-slot="ruler-${orientation}-surface"]`).boundingBox();
  if (!box) throw new Error('ruler not visible');
  return orientation === 'top'
    ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function activeGuides(page: Page): Promise<Guide[]> {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m607.store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.doc.guides.map((g) => ({ ...g }));
  });
}

const positions = (guides: Guide[]) => guides.map(({ axis, position }) => [axis, position]);

async function undoLabel(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m607.store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabel;
  });
}

/**
 * Reads canvas device row `row` back (drawn now, same task) and counts pixels that are not the
 * white document (or transparent outside it), i.e. the black dashes of a guide on that row.
 */
async function darkPixelsOnRow(page: Page, row: number) {
  return page.evaluate((y) => {
    const w = window as unknown as TestWindow;
    // A readback needs a frame drawn in this task: replace the buffers so the frame changes.
    const store = w.__m607.store.getAppStore();
    const buffers = [...store.getState().bufferStore].map(([k, v]) => [k, v.slice()] as const);
    store.setState({ bufferStore: new Map(buffers) });
    const probe = w.__pvCanvas;
    if (!probe.flush()) throw new Error('no frame drawn');
    const { canvas } = probe;
    const gl = canvas.getContext('webgl2')!;
    const pixels = new Uint8Array(canvas.width * 4);
    gl.readPixels(0, canvas.height - 1 - y, canvas.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let dark = 0;
    for (let x = 0; x < canvas.width; x++) {
      if (pixels[x * 4 + 3] === 255 && pixels[x * 4]! < 128) dark++;
    }
    return dark;
  }, row);
}

test('dragging out of the rulers creates guides at the dropped document position', async ({
  page,
}) => {
  await openDocument(page);
  // Top ruler → horizontal guide (axis y); left ruler → vertical guide (axis x).
  await drag(page, await rulerPoint(page, 'top'), await clientOf(page, 120, 57));
  expect(positions(await activeGuides(page))).toEqual([['y', 57]]);
  expect(await undoLabel(page)).toBe('New Guide');
  await drag(page, await rulerPoint(page, 'left'), await clientOf(page, 123, 40));
  expect(positions(await activeGuides(page))).toEqual([
    ['y', 57],
    ['x', 123],
  ]);
  await expect(page.getByRole('tab').first()).toHaveAccessibleName('Guides*');

  // Within 6 screen px of the document centre (x = 100) the guide snaps onto it.
  await drag(page, await rulerPoint(page, 'left'), await clientOf(page, 96, 40));
  expect(positions(await activeGuides(page)).at(-1)).toEqual(['x', 100]);
  // With View > Snap off it lands where it is dropped.
  await pressShortcut(page, 'Control+Shift+;');
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as TestWindow).__m607.store.getAppStore().getState().ui.snap,
      ),
    )
    .toBe(false);
  await drag(page, await rulerPoint(page, 'left'), await clientOf(page, 96, 40));
  expect(positions(await activeGuides(page)).at(-1)).toEqual(['x', 96]);

  // Released back over the ruler: no guide.
  const before = (await activeGuides(page)).length;
  const top = await rulerPoint(page, 'top');
  await drag(page, top, { x: top.x + 30, y: top.y });
  expect(await activeGuides(page)).toHaveLength(before);
});

test('guides move and delete by dragging, undoably; locked guides do not move', async ({
  page,
}) => {
  await openDocument(page);
  await page.evaluate(() => (window as unknown as TestWindow).__m607.guides.createGuide('x', 60));
  const [guide] = await activeGuides(page);

  // Move: press on the guide (within 3 px), drop at x = 141.
  await drag(page, await clientOf(page, 60 + 2, 70), await clientOf(page, 141, 70));
  expect(positions(await activeGuides(page))).toEqual([['x', 141]]);
  expect((await activeGuides(page))[0]!.id).toBe(guide!.id);
  expect(await undoLabel(page)).toBe('Move Guide');

  // Delete: drag it back onto the left ruler.
  await drag(page, await clientOf(page, 141, 70), await rulerPoint(page, 'left'));
  expect(await activeGuides(page)).toEqual([]);
  expect(await undoLabel(page)).toBe('Delete Guide');

  await pressShortcut(page, 'Control+z');
  expect(positions(await activeGuides(page))).toEqual([['x', 141]]);
  await pressShortcut(page, 'Control+z');
  expect(positions(await activeGuides(page))).toEqual([['x', 60]]);
  await pressShortcut(page, 'Control+Shift+z');
  expect(positions(await activeGuides(page))).toEqual([['x', 141]]);

  // Lock Guides (Ctrl+Alt+;): a drag on the guide no longer moves it.
  await pressShortcut(page, 'Control+Alt+;');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const state = (window as unknown as TestWindow).__m607.store.getAppStore().getState();
        return state.documents[state.activeDocumentId!]!.doc.guidesLocked;
      }),
    )
    .toBe(true);
  await page.evaluate(() =>
    (window as unknown as TestWindow).__m607.store.getAppStore().setState({ activeToolId: 'zoom' }),
  );
  await drag(page, await clientOf(page, 141, 70), await clientOf(page, 30, 70));
  expect(positions(await activeGuides(page))).toEqual([['x', 141]]);
  await drag(page, await clientOf(page, 141, 70), await rulerPoint(page, 'left'));
  expect(positions(await activeGuides(page))).toEqual([['x', 141]]);
});

test('Ctrl+; hides the guides on the canvas; exports never contain them', async ({ page }) => {
  await openDocument(page);
  await page.evaluate(() => (window as unknown as TestWindow).__m607.guides.createGuide('y', 57));
  const row = PAN_Y + 57;
  expect(await darkPixelsOnRow(page, row)).toBeGreaterThan(50);
  expect(await darkPixelsOnRow(page, row + 1)).toBe(0);

  await pressShortcut(page, 'Control+;');
  expect(
    await page.evaluate(
      () =>
        (window as unknown as TestWindow).__m607.store.getAppStore().getState().ui.guidesVisible,
    ),
  ).toBe(false);
  expect(await darkPixelsOnRow(page, row)).toBe(0);
  await pressShortcut(page, 'Control+;');
  expect(await darkPixelsOnRow(page, row)).toBeGreaterThan(50);

  // Exported pixels (guides visible): the plain white document.
  const exported = await page.evaluate(async () => {
    const m = (window as unknown as TestWindow).__m607;
    const state = m.store.getAppStore().getState();
    const doc = state.documents[state.activeDocumentId!]!.doc;
    const bytes = await m.fileActions.encodeDocument(doc, state.bufferStore, {
      format: 'png',
      quality: 90,
    });
    const decoded = await m.codec.decodeImage(bytes);
    let notWhite = 0;
    for (let i = 0; i < decoded.pixels.length; i++) if (decoded.pixels[i] !== 255) notWhite++;
    return { width: decoded.width, height: decoded.height, notWhite };
  });
  expect(exported).toEqual({ width: DOC_W, height: DOC_H, notWhite: 0 });
});

test('guides survive save, close and reopen', async ({ page }) => {
  await openDocument(page);
  await page.evaluate(() => {
    const { guides } = (window as unknown as TestWindow).__m607;
    guides.createGuide('x', 12.5);
    guides.createGuide('y', 99);
    guides.setGuidesLocked(true);
  });
  const before = await activeGuides(page);

  await page.evaluate(() =>
    (window as unknown as TestWindow).__m607.answers.push('/virtual/g.pvs'),
  );
  await pressShortcut(page, 'Control+s');
  const saveCell = page.locator('[data-slot="status"] [data-cell="save"]');
  await expect(saveCell).toHaveText('SAVED');
  await pressShortcut(page, 'Control+w');
  await expect(page.getByRole('tab')).toHaveCount(0);

  await page.evaluate(() =>
    (window as unknown as TestWindow).__m607.answers.push('/virtual/g.pvs'),
  );
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press('Control+o');
  await expect(page.getByRole('tab')).toHaveCount(1);
  expect(await activeGuides(page)).toEqual(before);
  expect(
    await page.evaluate(() => {
      const state = (window as unknown as TestWindow).__m607.store.getAppStore().getState();
      return state.documents[state.activeDocumentId!]!.doc.guidesLocked;
    }),
  ).toBe(true);
});

test('View > New Guide… adds a guide at the typed position', async ({ page }) => {
  await openDocument(page);
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.locator('[data-item-id="view.new-guide"]').click();
  await page.getByTestId('new-guide-vertical').click();
  await page.getByTestId('new-guide-position').fill('37.25');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(positions(await activeGuides(page))).toEqual([['x', 37.25]]);
});

test('guides still render and move with the rulers hidden', async ({ page }) => {
  const id = await openDocument(page);
  await drag(page, await rulerPoint(page, 'top'), await clientOf(page, 120, 57));
  expect(positions(await activeGuides(page))).toEqual([['y', 57]]);

  // Hide the rulers (Ctrl+R): the canvas grows, then the view is put back at the test pan.
  await pressShortcut(page, 'Control+r');
  await expect(page.locator('[data-slot="ruler-top-surface"]')).toHaveCount(0);
  await expect
    .poll(async () => {
      const box = await surfaceBox(page);
      return page.evaluate(
        ({ docId, w }) =>
          (window as unknown as TestWindow).__m607.viewState.getViewport(docId)!.canvasWidth === w,
        { docId: id, w: Math.round(box.width) },
      );
    })
    .toBe(true);
  await page.evaluate(
    ({ docId, x, y }) => {
      const { viewState } = (window as unknown as TestWindow).__m607;
      const current = viewState.getViewport(docId)!;
      viewState.setViewport(docId, Object.freeze({ ...current, zoom: 1, panX: x, panY: y }));
    },
    { docId: id, x: PAN_X, y: PAN_Y },
  );
  expect(await darkPixelsOnRow(page, PAN_Y + 57)).toBeGreaterThan(50);

  // The guide is still picked up and moved by a drag on the canvas.
  await drag(page, await clientOf(page, 120, 57 + 2), await clientOf(page, 120, 90));
  expect(positions(await activeGuides(page))).toEqual([['y', 90]]);
  expect(await undoLabel(page)).toBe('Move Guide');
  expect(await darkPixelsOnRow(page, PAN_Y + 90)).toBeGreaterThan(50);
  expect(await darkPixelsOnRow(page, PAN_Y + 57)).toBe(0);
});
