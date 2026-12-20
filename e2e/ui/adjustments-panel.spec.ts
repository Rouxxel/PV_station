import { expect, test, type Page } from '@playwright/test';
import type { AdjustmentType, HslParams } from '../../src/core/adjustments/types';

// Properties panel adjustment editors: creation from Layer > New Adjustment Layer and from the
// Layers footer, live HSL drags, the one-step undo contract, and persistence in `.pvs` projects.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  viewport: typeof import('../../src/app/canvas/viewportState.ts');
}

interface TestWindow {
  __m703: Modules & {
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
  __pvCanvas?: { canvas: HTMLCanvasElement; flush(): boolean };
}

const SIZE = 32;
const LABELS: Record<AdjustmentType, string> = {
  hsl: 'HSL',
  curves: 'Curves',
  levels: 'Levels',
  exposure: 'Exposure',
};

test.use({ viewport: { width: 1280, height: 800 } });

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
      viewport: await load('/src/app/canvas/viewportState.ts'),
    };
    const hooks: TestWindow['__m703'] = { ...modules, answers: [], requests: [] };
    (window as unknown as TestWindow).__m703 = hooks;
    modules.native.resetVirtualFileSystem();
    modules.native.setDialogResponder((request) => {
      hooks.requests.push(request);
      return hooks.answers.shift() ?? null;
    });
  });
  await createRedDocument(page);
  await waitForViewport(page);
});

const propertiesBody = (page: Page) =>
  page.locator('[data-slot="properties"] .properties-panel__body');
const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');
const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });

/** A flat red document: hue rotations are obvious in the composited centre pixel. */
async function createRedDocument(page: Page) {
  await page.evaluate((size) => {
    const m = (window as unknown as TestWindow).__m703;
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([255, 0, 0, 255], i);
    m.documents.newDocumentFromPixels({
      name: 'Adjustments',
      width: size,
      height: size,
      pixels,
    });
  }, SIZE);
}

async function waitForViewport(page: Page) {
  await page.waitForFunction(() => {
    const m = (window as unknown as TestWindow).__m703;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    return id !== null && m.viewport.getViewport(id) !== undefined;
  });
}

/** RGB the canvas shows at the document centre (flushed and read back in one browser task). */
async function centrePixel(page: Page): Promise<number[]> {
  return page.evaluate((size) => {
    const m = (window as unknown as TestWindow).__m703;
    const probe = (window as unknown as TestWindow).__pvCanvas;
    if (!probe) throw new Error('canvas probe is unavailable');
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    if (id === null) throw new Error('no active document');
    const entry = state.documents[id]!;
    const base = entry.doc.layers.find((layer) => layer.kind === 'pixel');
    if (!base || base.kind !== 'pixel') throw new Error('no pixel layer');
    const pixels = state.bufferStore.get(base.buffer);
    if (!pixels) throw new Error('missing base buffer');
    // Buffers are never mutated in place. Replacing one guarantees this flush draws a frame
    // whose pixels may be read back (WebGL does not preserve the drawing buffer).
    state.bufferStore.set(base.buffer, pixels.slice());
    probe.flush();
    const view = m.viewport.getViewport(id);
    if (!view) throw new Error('viewport is not measured');
    const x = Math.floor(view.panX + (size / 2) * view.zoom);
    const y = Math.floor(view.panY + (size / 2) * view.zoom);
    const gl = probe.canvas.getContext('webgl2');
    if (!gl) throw new Error('WebGL2 is unavailable');
    const pixel = new Uint8Array(4);
    gl.readPixels(x, probe.canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return [pixel[0]!, pixel[1]!, pixel[2]!];
  }, SIZE);
}

/** Active adjustment params plus the document history/dirty state, serializable and typed. */
async function adjustmentSnapshot(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m703;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    if (id === null) return null;
    const entry = state.documents[id]!;
    const layer = entry.doc.layers.find((candidate) => candidate.id === entry.doc.activeLayerId);
    if (!layer || layer.kind !== 'adjustment') return null;
    return {
      id: layer.id,
      name: layer.name,
      type: layer.adjustment.type,
      params: structuredClone(layer.adjustment.params),
      active: entry.doc.activeLayerId,
      names: entry.doc.layers.map((candidate) => candidate.name),
      undo: entry.history.undoLabels(),
      redo: entry.history.redoLabels(),
      dirty: entry.dirty,
      filePath: entry.filePath,
    };
  });
}

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m703.answers.push(answer);
  }, path);
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

async function createThroughMenu(page: Page, type: AdjustmentType) {
  await topMenu(page, 'Layer').click();
  await page.getByRole('menuitem', { name: 'New Adjustment Layer', exact: true }).hover();
  await page.getByRole('menuitem', { name: LABELS[type], exact: true }).click();
}

test('Layer > New Adjustment Layer creates all four types above the active layer', async ({
  page,
}) => {
  for (const type of ['hsl', 'curves', 'levels', 'exposure'] as const) {
    await createThroughMenu(page, type);
    const state = await adjustmentSnapshot(page);
    expect(state?.type).toBe(type);
    expect(state?.name).toBe(LABELS[type]);
    expect(state?.active).toBe(state?.id);
  }

  // Bottom -> top in the document: every new layer landed directly above the previously active
  // one. Rows read in reverse (topmost first) and use glyphs rather than pixel thumbnails.
  const state = await adjustmentSnapshot(page);
  expect(state?.names).toEqual(['Adjustments', 'HSL', 'Curves', 'Levels', 'Exposure']);
  await expect(page.locator('[data-kind="adjustment"] .layer-row__name')).toHaveText([
    'Exposure',
    'Levels',
    'Curves',
    'HSL',
  ]);
  await expect(page.locator('[data-kind="adjustment"] .layer-row__glyph')).toHaveCount(4);
  await expect(page.locator('[data-kind="adjustment"] canvas.layer-row__thumb')).toHaveCount(0);

  // Curves and Levels are renderable, serializable adjustment layers already; their editors are
  // explicit placeholders until the next update. Exposure and HSL own live controls.
  await page.locator('.layer-row__name', { hasText: 'Curves' }).click();
  await expect(propertiesBody(page)).toContainText('CONTROLS IN THE NEXT UPDATE');
  await page.locator('.layer-row__name', { hasText: 'Levels' }).click();
  await expect(propertiesBody(page)).toContainText('CONTROLS IN THE NEXT UPDATE');
  await page.locator('.layer-row__name', { hasText: 'Exposure' }).click();
  await expect(page.getByTestId('exposure-controls')).toBeVisible();
  await page.locator('.layer-row__name', { hasText: 'HSL' }).click();
  await expect(page.getByTestId('hsl-controls')).toBeVisible();
});

test('the Layers footer button opens the same list with keyboard menu behaviour', async ({
  page,
}) => {
  const button = page.getByTestId('new-adjustment-button');
  await button.click();
  const menu = page.getByTestId('new-adjustment-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText(['HSL', 'Curves', 'Levels', 'Exposure']);
  await expect(menu.getByRole('menuitem', { name: 'HSL' })).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();

  await button.click();
  await expect(menu.getByRole('menuitem', { name: 'HSL' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: 'Exposure' })).toBeFocused();
  await page.keyboard.press('Enter');
  const state = await adjustmentSnapshot(page);
  expect(state?.type).toBe('exposure');
  expect(state?.names).toEqual(['Adjustments', 'Exposure']);
  await expect(page.getByTestId('exposure-controls')).toBeVisible();
});

test('HSL hue drag previews live, commits one undo step, undoes and persists in .pvs', async ({
  page,
}) => {
  await createThroughMenu(page, 'hsl');
  await expect(page.getByTestId('hsl-controls')).toBeVisible();
  const initial = await adjustmentSnapshot(page);
  expect(initial?.undo).toEqual(['New Adjustment Layer']);

  // Start clean: a live drag must not itself flip the dirty flag or append history.
  await answerNextDialog(page, '/virtual/adjustments.pvs');
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  expect((await adjustmentSnapshot(page))?.dirty).toBe(false);

  const originalPixel = await centrePixel(page);
  expect(originalPixel[0]).toBeGreaterThan(200);
  expect(originalPixel[1]).toBeLessThan(20);

  const slider = page.getByTestId('hsl-hue').getByRole('slider');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  const box = await slider.boundingBox();
  if (!box) throw new Error('hue slider has no box');
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx, cy - 60, { steps: 6 });
  await expect(slider).toHaveAttribute('aria-valuenow', '60');

  // While the pointer is still down, the composited canvas already shows the preview...
  const previewPixel = await centrePixel(page);
  expect(previewPixel).not.toEqual(originalPixel);
  // ...but neither history nor the dirty flag has moved.
  const during = await adjustmentSnapshot(page);
  expect(during?.undo).toEqual(initial?.undo);
  expect(during?.dirty).toBe(false);

  await page.mouse.move(cx, cy - 120, { steps: 6 });
  await expect(slider).toHaveAttribute('aria-valuenow', '120');
  await page.mouse.up();

  // Release records the whole gesture once, from identity params to +120 degrees.
  const committed = await adjustmentSnapshot(page);
  expect(committed?.undo).toEqual(['New Adjustment Layer', 'Adjustment']);
  expect(committed?.dirty).toBe(true);
  expect(committed?.type).toBe('hsl');
  if (committed?.type !== 'hsl') throw new Error('expected an HSL layer');
  expect((committed.params as HslParams).master.hue).toBe(120);
  const adjustedPixel = await centrePixel(page);
  expect(adjustedPixel).not.toEqual(originalPixel);

  // Undo restores the original render; redo restores the adjusted one.
  await pressShortcut(page, 'Control+Z');
  const undone = await adjustmentSnapshot(page);
  if (undone?.type !== 'hsl') throw new Error('expected an HSL layer after undo');
  expect((undone.params as HslParams).master.hue).toBe(0);
  expect(undone.redo).toEqual(['Adjustment']);
  expect(await centrePixel(page)).toEqual(originalPixel);

  await pressShortcut(page, 'Control+Shift+Z');
  const redone = await adjustmentSnapshot(page);
  if (redone?.type !== 'hsl') throw new Error('expected an HSL layer after redo');
  expect((redone.params as HslParams).master.hue).toBe(120);
  expect(await centrePixel(page)).toEqual(adjustedPixel);

  // Save, close and reopen: params survive project serialization and remain live in the panel.
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  expect((await adjustmentSnapshot(page))?.filePath).toBe('/virtual/adjustments.pvs');
  await pressShortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);

  await answerNextDialog(page, '/virtual/adjustments.pvs');
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await waitForViewport(page);
  const reopened = await adjustmentSnapshot(page);
  expect(reopened?.dirty).toBe(false);
  expect(reopened?.type).toBe('hsl');
  if (reopened?.type !== 'hsl') throw new Error('expected an HSL layer after reopening');
  expect((reopened.params as HslParams).master.hue).toBe(120);
  await expect(page.getByTestId('hsl-hue').getByRole('slider')).toHaveAttribute(
    'aria-valuenow',
    '120',
  );
  expect(await centrePixel(page)).toEqual(adjustedPixel);
});
