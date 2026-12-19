import { expect, test, type Page } from '@playwright/test';

// Layer operations: new, duplicate, delete, drag reorder, arrange, opacity and blend mode. Each
// changes the canvas and the panel and is one undoable step; locked layers refuse edits.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  layers: typeof import('../../src/state/actions/layers.ts');
  store: typeof import('../../src/state/store.ts');
  viewport: typeof import('../../src/app/canvas/viewportState.ts');
};

test.use({ viewport: { width: 1280, height: 800 } });

const SIZE = 64;
const RED = [255, 0, 0];
const YELLOW = [255, 255, 0];
const GREEN = [0, 255, 0];
// Bottom -> top. Panel rows read top -> bottom: Top, Middle, Lower, Base.
const LAYERS = [
  { id: 'base', name: 'Base', rgb: [0, 0, 255] },
  { id: 'lower', name: 'Lower', rgb: GREEN },
  { id: 'middle', name: 'Middle', rgb: YELLOW },
  { id: 'top', name: 'Top', rgb: RED },
];

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ size, layers }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as Modules['documents'];
      const buffers = new Map<string, Uint8ClampedArray>();
      const tree = layers.map(({ id, name, rgb }) => {
        const pixels = new Uint8ClampedArray(size * size * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.set([...rgb, 255], i);
        buffers.set(`buf-${id}`, pixels);
        return {
          id,
          kind: 'pixel' as const,
          name,
          visible: true,
          locked: false,
          opacity: 1,
          mask: null,
          clipped: false,
          blendMode: 'normal' as const,
          buffer: `buf-${id}`,
          width: size,
          height: size,
          offsetX: 0,
          offsetY: 0,
        };
      });
      documents.openLoadedDocument({
        doc: {
          id: 'ops-doc',
          name: 'Ops',
          width: size,
          height: size,
          ppi: 72,
          layers: tree,
          activeLayerId: 'top',
          selectedLayerIds: ['top'],
          selection: null,
          guides: [],
          guidesLocked: false,
          colorSpace: 'srgb-8',
        },
        buffers,
        name: 'Ops',
        filePath: 'C:/ops.pvs',
      });
    },
    { size: SIZE, layers: LAYERS },
  );
  await expect(rows(page)).toHaveCount(4);
  // The canvas mounts and fits the new document on a later frame.
  await expect.poll(() => centrePixel(page)).toEqual(RED);
});

const panel = (page: Page) => page.locator('[data-slot="layers"]');
const list = (page: Page) => panel(page).getByRole('listbox', { name: 'Layer list' });
const rows = (page: Page) => panel(page).getByRole('option');
const row = (page: Page, id: string) => panel(page).locator(`[data-layer-id="${id}"]`);
const rowName = (page: Page, id: string) => row(page, id).locator('.layer-row__name');
const names = (page: Page) => rows(page).locator('.layer-row__name');
const readout = (page: Page) => panel(page).locator('.layers-panel__readout');
const opacityField = (page: Page) => panel(page).getByRole('spinbutton', { name: 'OPACITY' });
const opacitySlider = (page: Page) => panel(page).getByRole('slider', { name: 'OPACITY' });
const blendButton = (page: Page) => panel(page).getByRole('button', { name: 'Blend mode' });

async function docState(page: Page) {
  return page.evaluate(async () => {
    const m = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const state = m.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      active: entry.doc.activeLayerId,
      selected: entry.doc.selectedLayerIds,
      layers: entry.doc.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        buffer: layer.kind === 'pixel' ? layer.buffer : null,
      })),
      buffers: [...state.bufferStore.keys()],
      undo: entry.history.undoLabels(),
    };
  });
}

/** RGB the canvas shows at the document centre (rendered and read back in one task). */
async function centrePixel(page: Page) {
  return page.evaluate(async () => {
    const m = (await import('/src/app/canvas/viewportState.ts' as string)) as Modules['viewport'];
    const probe = (
      window as unknown as { __pvCanvas: { canvas: HTMLCanvasElement; flush(): boolean } }
    ).__pvCanvas;
    // Nothing is drawn when nothing changed and the drawing buffer is not preserved: replace a
    // buffer (never mutated in place) so the flush draws a fresh frame to read back.
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const buffers = store.getAppStore().getState().bufferStore;
    buffers.set('buf-base', buffers.get('buf-base')!.slice());
    probe.flush();
    const { canvas } = probe;
    const view = m.getViewport('ops-doc')!;
    const x = Math.floor(view.panX + 32 * view.zoom);
    const y = Math.floor(view.panY + 32 * view.zoom);
    const gl = canvas.getContext('webgl2')!;
    const pixel = new Uint8Array(4);
    gl.readPixels(x, canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return [pixel[0], pixel[1], pixel[2]];
  });
}

async function lock(page: Page, id: string) {
  await row(page, id).hover();
  await row(page, id).getByRole('button', { name: 'Lock layer' }).click();
}

/** Presses on a row's name and moves to `targetY` in steps, leaving the button down. */
async function startDrag(page: Page, id: string, targetY: number) {
  const box = (await rowName(page, id).boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, box.y + box.height / 2 + 6, { steps: 2 });
  await page.mouse.move(box.x + 10, targetY, { steps: 6 });
}

test('the compartment and footer frame the list', async ({ page }) => {
  await expect(panel(page).locator('.layers-panel__props')).toBeVisible();
  await expect(blendButton(page)).toHaveText(/Normal/);
  await expect(opacityField(page)).toHaveValue('100');
  await expect(panel(page).locator('.layers-panel__footer')).toHaveCSS('height', '24px');
  await expect(readout(page)).toHaveText('01 SELECTED');
});

test('new layer from the footer and Ctrl+Shift+N, undoable', async ({ page }) => {
  await panel(page).getByRole('button', { name: 'New layer' }).click();
  await expect(names(page)).toHaveText(['Layer 1', 'Top', 'Middle', 'Lower', 'Base']);
  let state = await docState(page);
  const added = state.layers[4]!;
  expect(state.active).toBe(added.id);
  expect(state.buffers).toContain(added.buffer);
  // Transparent: the canvas still shows the red layer below it.
  expect(await centrePixel(page)).toEqual(RED);

  await list(page).focus();
  await page.keyboard.press('Control+Shift+N');
  await expect(names(page).first()).toHaveText('Layer 2');
  state = await docState(page);
  expect(state.undo).toEqual(['New Layer', 'New Layer']);

  await page.keyboard.press('Control+Z');
  await page.keyboard.press('Control+Z');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect((await docState(page)).buffers).not.toContain(added.buffer);
  await page.keyboard.press('Control+Shift+Z');
  await expect(names(page).first()).toHaveText('Layer 1');
});

test('Ctrl+J duplicates; Delete removes from the focused list; undo restores the pixels', async ({
  page,
}) => {
  await rowName(page, 'top').click();
  await page.keyboard.press('Control+J');
  await expect(names(page)).toHaveText(['Top copy', 'Top', 'Middle', 'Lower', 'Base']);
  const copy = (await docState(page)).layers[4]!;
  expect(copy.buffer).not.toBe('buf-top');

  // Delete the copy and the original: the yellow layer shows through.
  await rowName(page, 'top').click({ modifiers: ['Shift'] });
  await expect(list(page)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(names(page)).toHaveText(['Middle', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(YELLOW);
  let state = await docState(page);
  expect(state.undo).toEqual(['Duplicate Layers', 'Delete Layers']);
  expect(state.buffers).not.toContain('buf-top');

  await page.keyboard.press('Control+Z');
  await expect(names(page)).toHaveText(['Top copy', 'Top', 'Middle', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(RED);
  state = await docState(page);
  expect(state.buffers).toContain('buf-top');
  await page.keyboard.press('Control+Shift+Z');
  await expect(names(page)).toHaveText(['Middle', 'Lower', 'Base']);

  // Footer trash, then Backspace.
  await rowName(page, 'middle').click();
  await panel(page).getByRole('button', { name: 'Delete layers' }).click();
  await expect(names(page)).toHaveText(['Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(GREEN);
  await rowName(page, 'lower').click();
  await page.keyboard.press('Backspace');
  await expect(names(page)).toHaveText(['Base']);
});

test('deleting the last layer is refused', async ({ page }) => {
  await rowName(page, 'top').click();
  await rowName(page, 'base').click({ modifiers: ['Shift'] });
  await expect(panel(page).getByRole('button', { name: 'Delete layers' })).toBeDisabled();
  await page.keyboard.press('Delete');
  await expect(readout(page)).toHaveText('CANNOT DELETE THE LAST LAYER');
  await expect(rows(page)).toHaveCount(4);
  expect((await docState(page)).undo).toEqual([]);
});

test('drag reorder shows an insertion line and moves the selection together', async ({ page }) => {
  await rowName(page, 'top').click();
  await rowName(page, 'middle').click({ modifiers: ['Control'] });
  const lower = (await row(page, 'lower').boundingBox())!;
  await startDrag(page, 'middle', lower.y + lower.height - 4);
  await expect(row(page, 'top')).toHaveAttribute('data-dragging', '');
  await expect(row(page, 'middle')).toHaveAttribute('data-dragging', '');
  await expect(row(page, 'top')).toHaveCSS('outline-style', 'solid');
  const line = panel(page).locator('.layers-panel__insert');
  await expect(line).toHaveCSS('height', '2px');
  const lineBox = (await line.boundingBox())!;
  expect(Math.abs(lineBox.y + 1 - (lower.y + lower.height))).toBeLessThanOrEqual(1);
  await page.mouse.up();

  await expect(names(page)).toHaveText(['Lower', 'Top', 'Middle', 'Base']);
  await expect(line).toHaveCount(0);
  expect(await centrePixel(page)).toEqual(GREEN);
  const state = await docState(page);
  expect(state.undo).toEqual(['Move Layers']);
  expect(state.selected.sort()).toEqual(['middle', 'top']);

  await page.keyboard.press('Control+Z');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(RED);
  await page.keyboard.press('Control+Shift+Z');
  await expect(names(page)).toHaveText(['Lower', 'Top', 'Middle', 'Base']);
});

test('Escape cancels a drag', async ({ page }) => {
  await rowName(page, 'top').click();
  const base = (await row(page, 'base').boundingBox())!;
  await startDrag(page, 'top', base.y + base.height - 4);
  await expect(panel(page).locator('.layers-panel__insert')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(panel(page).locator('.layers-panel__insert')).toHaveCount(0);
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect((await docState(page)).undo).toEqual([]);
});

test('Arrange shortcuts move the selection within its parent', async ({ page }) => {
  await rowName(page, 'top').click();
  await page.keyboard.press('Control+[');
  await expect(names(page)).toHaveText(['Middle', 'Top', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(YELLOW);
  await page.keyboard.press('Control+Shift+[');
  await expect(names(page)).toHaveText(['Middle', 'Lower', 'Base', 'Top']);
  await page.keyboard.press('Control+]');
  await expect(names(page)).toHaveText(['Middle', 'Lower', 'Top', 'Base']);
  await page.keyboard.press('Control+Shift+]');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(RED);
  expect((await docState(page)).undo).toEqual([
    'Move Layers',
    'Move Layers',
    'Move Layers',
    'Move Layers',
  ]);
});

test('Layer menu: New, Duplicate, Delete and Arrange', async ({ page }) => {
  const menubar = page.getByRole('menubar');
  await menubar.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Layer' });
  await expect(menu.getByRole('menuitem', { name: /Duplicate Layers/ })).toContainText('Ctrl+J');
  await menu.getByRole('menuitem', { name: /Duplicate Layers/ }).click();
  await expect(names(page)).toHaveText(['Top copy', 'Top', 'Middle', 'Lower', 'Base']);
  await menubar.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await menu.getByRole('menuitem', { name: /Delete Layers/ }).click();
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
});

test('opacity fader updates the canvas live and commits one step per drag', async ({ page }) => {
  await opacitySlider(page).scrollIntoViewIfNeeded();
  const box = (await opacitySlider(page).boundingBox())!;
  const y = box.y + box.height / 2;
  // Grab the cap (at 100 %, the right end) and drag towards the middle.
  await page.mouse.move(box.x + box.width - 5, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 20, y, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  const live = await docState(page);
  const opacity = live.layers[3]!.opacity;
  expect(opacity).toBeGreaterThan(0.3);
  expect(opacity).toBeLessThan(0.7);
  expect(live.undo).toEqual([]);
  const [r, g, b] = await centrePixel(page);
  // Red over yellow at partial opacity: green falls between the two.
  expect(r).toBe(255);
  expect(g).toBeGreaterThan(60);
  expect(g).toBeLessThan(200);
  expect(b).toBe(0);
  await page.mouse.up();

  const state = await docState(page);
  expect(state.undo).toEqual(['Opacity']);
  await expect(opacityField(page)).toHaveValue(String(Math.round(opacity * 100)));
  await expect(row(page, 'top').locator('.layer-row__hint')).toContainText(
    String(Math.round(opacity * 100)),
  );

  await page.keyboard.press('Control+Z');
  expect((await docState(page)).layers[3]!.opacity).toBe(1);
  expect(await centrePixel(page)).toEqual(RED);
  await page.keyboard.press('Control+Shift+Z');
  expect((await docState(page)).layers[3]!.opacity).toBe(opacity);

  // Typing a value also commits one step, applied to every selected layer.
  await rowName(page, 'middle').click({ modifiers: ['Control'] });
  await opacityField(page).fill('25');
  await opacityField(page).press('Enter');
  const typed = await docState(page);
  expect(typed.undo).toEqual(['Opacity', 'Opacity']);
  expect([typed.layers[2]!.opacity, typed.layers[3]!.opacity]).toEqual([0.25, 0.25]);
});

test('blend select previews on hover, Escape restores, click commits one step', async ({
  page,
}) => {
  await blendButton(page).click();
  const options = page.getByRole('listbox', { name: 'Blend modes' });
  await expect(options.getByRole('option')).toHaveCount(12);
  await options.getByRole('option', { name: 'Difference' }).hover();
  // Red difference yellow = green, shown before anything is committed.
  expect(await centrePixel(page)).toEqual(GREEN);
  expect((await docState(page)).undo).toEqual([]);
  await options.getByRole('option', { name: 'Screen' }).hover();
  expect(await centrePixel(page)).toEqual(YELLOW);
  await page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);
  expect(await centrePixel(page)).toEqual(RED);
  expect((await docState(page)).layers[3]!.blendMode).toBe('normal');

  await blendButton(page).click();
  await options.getByRole('option', { name: 'Multiply' }).hover();
  await options.getByRole('option', { name: 'Difference' }).hover();
  await options.getByRole('option', { name: 'Difference' }).click();
  await expect(blendButton(page)).toHaveText(/Difference/);
  expect(await centrePixel(page)).toEqual(GREEN);
  expect((await docState(page)).undo).toEqual(['Blend Mode']);
  await expect(row(page, 'top').locator('.layer-row__hint')).toContainText('DIFF');

  await page.keyboard.press('Control+Z');
  expect(await centrePixel(page)).toEqual(RED);
  await page.keyboard.press('Control+Shift+Z');
  expect(await centrePixel(page)).toEqual(GREEN);
});

test('locked layers refuse delete, move, opacity and blend changes; duplicate works', async ({
  page,
}) => {
  await lock(page, 'top');
  await rowName(page, 'top').click();
  await expect(blendButton(page)).toBeDisabled();
  await expect(opacitySlider(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(panel(page).getByRole('button', { name: 'Delete layers' })).toBeDisabled();

  await page.keyboard.press('Delete');
  await expect(readout(page)).toHaveText('LAYER LOCKED');
  await page.keyboard.press('Control+[');
  const middle = (await row(page, 'middle').boundingBox())!;
  await startDrag(page, 'top', middle.y + middle.height - 4);
  await expect(panel(page).locator('.layers-panel__insert')).toHaveCount(0);
  await page.mouse.up();
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect(await centrePixel(page)).toEqual(RED);
  expect((await docState(page)).undo).toEqual(['Lock Layer']);

  await page.keyboard.press('Control+J');
  await expect(names(page)).toHaveText(['Top copy', 'Top', 'Middle', 'Lower', 'Base']);
  await expect(row(page, 'top')).toHaveAttribute('data-locked', '');
});
