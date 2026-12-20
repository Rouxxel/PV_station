import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildCurveLut } from '../../src/core/adjustments/curves';
import type { CurvesParams, LevelsParams } from '../../src/core/adjustments/types';

// Curves and Levels properties editors: graph gestures, numeric point edits, point-count
// refusal, Levels live faders, per-channel params, undo grouping and project persistence.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  store: typeof import('../../src/state/store.ts');
  documents: typeof import('../../src/state/actions/documents.ts');
  adjustments: typeof import('../../src/state/actions/adjustments.ts');
  viewport: typeof import('../../src/app/canvas/viewportState.ts');
}

interface TestWindow {
  __m704: Modules & {
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
  __pvCanvas?: { canvas: HTMLCanvasElement; flush(): boolean };
}

const SIZE = 32;
const PROJECT = '/virtual/curves-levels.pvs';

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
      adjustments: await load('/src/state/actions/adjustments.ts'),
      viewport: await load('/src/app/canvas/viewportState.ts'),
    };
    const hooks: TestWindow['__m704'] = { ...modules, answers: [], requests: [] };
    (window as unknown as TestWindow).__m704 = hooks;
    modules.native.resetVirtualFileSystem();
    modules.native.setDialogResponder((request) => {
      hooks.requests.push(request);
      return hooks.answers.shift() ?? null;
    });
  });
  await createGreyDocument(page);
  await waitForViewport(page);
});

const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');
const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });

async function createGreyDocument(page: Page) {
  await page.evaluate((size) => {
    const m = (window as unknown as TestWindow).__m704;
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([128, 128, 128, 255], i);
    m.documents.newDocumentFromPixels({
      name: 'Curves Levels',
      width: size,
      height: size,
      pixels,
    });
  }, SIZE);
}

async function waitForViewport(page: Page) {
  await page.waitForFunction(() => {
    const m = (window as unknown as TestWindow).__m704;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    return id !== null && m.viewport.getViewport(id) !== undefined;
  });
}

/** RGB the canvas shows at the document centre (flushed and read back in one browser task). */
async function centrePixel(page: Page): Promise<number[]> {
  return page.evaluate((size) => {
    const m = (window as unknown as TestWindow).__m704;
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

async function adjustmentSnapshot(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m704;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    if (id === null) return null;
    const entry = state.documents[id]!;
    const layer = entry.doc.layers.find((candidate) => candidate.id === entry.doc.activeLayerId);
    if (!layer || layer.kind !== 'adjustment') return null;
    return {
      id: layer.id,
      type: layer.adjustment.type,
      params: structuredClone(layer.adjustment.params),
      undo: entry.history.undoLabels(),
      redo: entry.history.redoLabels(),
      dirty: entry.dirty,
      filePath: entry.filePath,
    };
  });
}

/** The render-only adjustment override while a control gesture is live. */
async function adjustmentPreviewSnapshot(page: Page) {
  return page.evaluate(() => {
    const preview = (
      window as unknown as TestWindow
    ).__m704.adjustments.adjustmentPreviewStore.getState().preview;
    return preview ? structuredClone(preview) : null;
  });
}

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m704.answers.push(answer);
  }, path);
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

async function createThroughMenu(page: Page, label: 'Curves' | 'Levels') {
  await topMenu(page, 'Layer').click();
  await page.getByRole('menuitem', { name: 'New Adjustment Layer', exact: true }).hover();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

async function saveClean(page: Page) {
  await answerNextDialog(page, PROJECT);
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  expect((await adjustmentSnapshot(page))?.dirty).toBe(false);
}

async function saveCloseReopen(page: Page) {
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  await pressShortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await answerNextDialog(page, PROJECT);
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await waitForViewport(page);
}

interface GraphGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function graphGeometry(graph: Locator): Promise<GraphGeometry> {
  return graph.evaluate((element) => {
    const svg = element as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    return {
      x: rect.left + svg.clientLeft,
      y: rect.top + svg.clientTop,
      width: svg.clientWidth,
      height: svg.clientHeight,
    };
  });
}

function graphPosition(geometry: GraphGeometry, x: number, y: number): [number, number] {
  return [geometry.x + (geometry.width * x) / 255, geometry.y + geometry.height * (1 - y / 255)];
}

async function clickGraphPoint(page: Page, graph: Locator, x: number, y: number) {
  const [px, py] = graphPosition(await graphGeometry(graph), x, y);
  await page.mouse.click(px, py);
}

async function fillNumeric(locator: Locator, value: string) {
  const field = locator.getByRole('spinbutton');
  await field.click();
  await field.fill(value);
  await field.press('Enter');
}

function expectGreyClose(pixel: number[], expected: number, tolerance = 2) {
  for (const channel of pixel) {
    expect(Math.abs(channel - expected)).toBeLessThanOrEqual(tolerance);
  }
}

async function expectNeutralBackground(locator: Locator) {
  const background = await locator.evaluate((element) => getComputedStyle(element).backgroundColor);
  const channels = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(background);
  expect(channels, `neutral background in ${background}`).not.toBeNull();
  expect(channels?.[1]).toBe(channels?.[2]);
  expect(channels?.[2]).toBe(channels?.[3]);
}

test('Curves adds and drags a point live, edits it numerically and persists it', async ({
  page,
}) => {
  await createThroughMenu(page, 'Curves');
  await expect(page.getByTestId('curves-controls')).toBeVisible();
  await expectNeutralBackground(page.getByTestId('curves-graph'));
  await saveClean(page);
  const initial = await adjustmentSnapshot(page);
  expect(initial?.undo).toEqual(['New Adjustment Layer']);
  expect(await centrePixel(page)).toEqual([128, 128, 128]);

  // Pressing in empty graph space inserts the point immediately, and the same gesture can drag it.
  const graph = page.getByTestId('curves-graph');
  const geometry = await graphGeometry(graph);
  const [sx, sy] = graphPosition(geometry, 64, 32);
  const [tx, ty] = graphPosition(geometry, 96, 160);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(tx, ty, { steps: 8 });

  let state = await adjustmentSnapshot(page);
  expect(state?.undo).toEqual(initial?.undo);
  expect(state?.dirty).toBe(false);
  expect(state?.type).toBe('curves');
  if (state?.type !== 'curves') throw new Error('expected a Curves layer');
  // The document itself still holds the committed identity curve; the inserted point lives in
  // the render-only preview channel until pointer release.
  expect((state.params as CurvesParams).rgb).toHaveLength(2);
  const preview = await adjustmentPreviewSnapshot(page);
  expect(preview?.layerId).toBe(state.id);
  expect(preview?.type).toBe('curves');
  let curve = (preview?.params as CurvesParams).rgb;
  expect(curve).toHaveLength(3);
  expect(curve[1]).toEqual({ x: 96, y: 160 });
  expect(await centrePixel(page)).not.toEqual([128, 128, 128]);

  // Release commits insertion plus drag as exactly one undoable adjustment step.
  await page.mouse.up();
  state = await adjustmentSnapshot(page);
  expect(state?.undo).toEqual(['New Adjustment Layer', 'Adjustment']);
  expect(state?.dirty).toBe(true);
  expect(await adjustmentPreviewSnapshot(page)).toBeNull();
  if (state?.type !== 'curves') throw new Error('expected a Curves layer after release');
  curve = (state.params as CurvesParams).rgb;
  expect(curve).toHaveLength(3);
  expect(curve[1]).toEqual({ x: 96, y: 160 });

  // Keyboard entry moves the selected point exactly; x=128 makes the uniform input hit y=200.
  await fillNumeric(page.getByTestId('curves-point-input'), '128');
  await fillNumeric(page.getByTestId('curves-point-output'), '200');
  state = await adjustmentSnapshot(page);
  if (state?.type !== 'curves') throw new Error('expected a Curves layer after numeric edits');
  curve = (state.params as CurvesParams).rgb;
  expect(curve[1]).toEqual({ x: 128, y: 200 });
  expectGreyClose(await centrePixel(page), 200);
  const expected = buildCurveLut(curve)[128]!;
  expect(expected).toBe(200);

  // Scrubbing a point readout commits the render-only preview once on release. Returning to
  // the start value inside one scrub still drops the preview without adding a history entry.
  const undoBeforeScrub = state?.undo ?? [];
  const inputLabel = page.getByTestId('curves-point-input').locator('label');
  const labelBox = await inputLabel.boundingBox();
  if (!labelBox) throw new Error('curves input label has no box');
  const labelX = labelBox.x + labelBox.width / 2;
  const labelY = labelBox.y + labelBox.height / 2;
  await page.mouse.move(labelX, labelY);
  await page.mouse.down();
  await page.mouse.move(labelX + 10, labelY, { steps: 5 });
  await page.mouse.up();
  state = await adjustmentSnapshot(page);
  expect(state?.undo).toHaveLength(undoBeforeScrub.length + 1);
  expect(await adjustmentPreviewSnapshot(page)).toBeNull();
  if (state?.type !== 'curves') throw new Error('expected a Curves layer after scrubbing');
  expect((state.params as CurvesParams).rgb[1]).toEqual({ x: 138, y: 200 });

  await page.mouse.move(labelX, labelY);
  await page.mouse.down();
  await page.mouse.move(labelX - 10, labelY, { steps: 5 });
  await page.mouse.move(labelX, labelY, { steps: 5 });
  await page.mouse.up();
  expect(await adjustmentPreviewSnapshot(page)).toBeNull();
  const returned = await adjustmentSnapshot(page);
  expect(returned?.undo).toEqual(state?.undo);
  if (returned?.type !== 'curves') throw new Error('expected a Curves layer after returning');
  expect((returned.params as CurvesParams).rgb[1]).toEqual({ x: 138, y: 200 });

  // Restore the original point for the persistence assertions below.
  await page.mouse.move(labelX, labelY);
  await page.mouse.down();
  await page.mouse.move(labelX - 10, labelY, { steps: 5 });
  await page.mouse.up();
  state = await adjustmentSnapshot(page);
  if (state?.type !== 'curves') throw new Error('expected a Curves layer after restoring');
  expect((state.params as CurvesParams).rgb[1]).toEqual({ x: 128, y: 200 });

  await saveCloseReopen(page);
  state = await adjustmentSnapshot(page);
  expect(state?.dirty).toBe(false);
  expect(state?.type).toBe('curves');
  if (state?.type !== 'curves') throw new Error('expected a Curves layer after reopening');
  expect((state.params as CurvesParams).rgb[1]).toEqual({ x: 128, y: 200 });
  // Point selection is panel state rather than document state: select the reopened point.
  await clickGraphPoint(page, page.getByTestId('curves-graph'), 128, 200);
  await expect(page.getByTestId('curves-point-input').getByRole('spinbutton')).toHaveValue('128');
  await expect(page.getByTestId('curves-point-output').getByRole('spinbutton')).toHaveValue('200');
  expectGreyClose(await centrePixel(page), 200);
});

test('Curves refuses a seventeenth point and double-click deletes an interior point', async ({
  page,
}) => {
  await createThroughMenu(page, 'Curves');
  const graph = page.getByTestId('curves-graph');
  await expect(graph).toHaveAttribute('data-point-count', '2');

  await clickGraphPoint(page, graph, 128, 128);
  await expect(page.getByTestId('curves-point-count')).toHaveText('03/16');
  for (const x of [16, 32, 48, 64, 80, 96, 112, 144, 160, 176, 192, 208, 224]) {
    await clickGraphPoint(page, graph, x, 128);
  }
  await expect(page.getByTestId('curves-point-count')).toHaveText('16/16');
  await expect(graph).toHaveAttribute('data-point-count', '16');
  await expect(graph).toHaveAttribute('data-refusals', '0');

  const before = await adjustmentSnapshot(page);
  await clickGraphPoint(page, graph, 240, 128);
  await expect(page.getByTestId('curves-point-count')).toHaveText('16/16');
  await expect(graph).toHaveAttribute('data-refusals', '1');
  const after = await adjustmentSnapshot(page);
  if (before?.type !== 'curves' || after?.type !== 'curves') {
    throw new Error('expected Curves layers around the refusal');
  }
  expect((after.params as CurvesParams).rgb).toEqual((before.params as CurvesParams).rgb);
  expect(after.undo).toEqual(before.undo);

  const geometry = await graphGeometry(graph);
  const [x, y] = graphPosition(geometry, 224, 128);
  await page.mouse.dblclick(x, y);
  await expect(page.getByTestId('curves-point-count')).toHaveText('15/16');
  const deleted = await adjustmentSnapshot(page);
  if (deleted?.type !== 'curves') throw new Error('expected a Curves layer after deletion');
  expect((deleted.params as CurvesParams).rgb.some((point) => point.x === 224)).toBe(false);

  // Channel selection edits an independent point list rather than reshaping the RGB master.
  await page.getByRole('button', { name: 'Red channel' }).click();
  await expect(page.getByTestId('curves-point-count')).toHaveText('02/16');
  await clickGraphPoint(page, graph, 64, 80);
  const channelEdit = await adjustmentSnapshot(page);
  if (channelEdit?.type !== 'curves') throw new Error('expected a Curves layer after channel edit');
  const channelParams = channelEdit.params as CurvesParams;
  expect(channelParams.r).toHaveLength(3);
  expect(channelParams.r[1]).toEqual({ x: 64, y: 80 });
  expect(channelParams.rgb).toEqual((deleted.params as CurvesParams).rgb);
});

test('Levels faders preview live, commit once, edit channels and persist', async ({ page }) => {
  await createThroughMenu(page, 'Levels');
  await expect(page.getByTestId('levels-controls')).toBeVisible();
  await expect(page.getByTestId('levels-histogram')).toContainText('HISTOGRAM // BELOW · LUMA');
  await expectNeutralBackground(page.locator('.levels-controls__histogram-graph'));
  await saveClean(page);
  const initial = await adjustmentSnapshot(page);
  expect(initial?.undo).toEqual(['New Adjustment Layer']);

  const slider = page.getByTestId('levels-in-black').getByRole('slider');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  const box = await slider.boundingBox();
  if (!box) throw new Error('input black fader has no box');
  const startX = box.x + 5;
  const y = box.y + box.height / 2;
  const targetX = startX + ((128 - 10) * 64) / 255;

  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(targetX, y, { steps: 8 });
  await expect(slider).toHaveAttribute('aria-valuenow', '64');

  // The preview is already composited, but the document, history and dirty flag are untouched
  // mid-drag; only the render-only side channel carries the live value.
  let state = await adjustmentSnapshot(page);
  expect(state?.undo).toEqual(initial?.undo);
  expect(state?.dirty).toBe(false);
  if (state?.type !== 'levels') throw new Error('expected a Levels layer during the drag');
  expect((state.params as LevelsParams).rgb.inBlack).toBe(0);
  const preview = await adjustmentPreviewSnapshot(page);
  expect(preview?.layerId).toBe(state.id);
  expect(preview?.type).toBe('levels');
  expect((preview?.params as LevelsParams).rgb.inBlack).toBe(64);
  const previewPixel = await centrePixel(page);
  expect(previewPixel[0]).toBeLessThan(128);

  await page.mouse.up();
  state = await adjustmentSnapshot(page);
  expect(state?.undo).toEqual(['New Adjustment Layer', 'Adjustment']);
  expect(state?.dirty).toBe(true);
  expect(await adjustmentPreviewSnapshot(page)).toBeNull();
  if (state?.type !== 'levels') throw new Error('expected a Levels layer after release');
  expect((state.params as LevelsParams).rgb.inBlack).toBe(64);

  // Output fields edit the same channel numerically, and the channel selector isolates edits.
  await fillNumeric(page.getByTestId('levels-out-white'), '200');
  await page.getByRole('button', { name: 'Red channel' }).click();
  await fillNumeric(page.getByTestId('levels-gamma'), '2');
  state = await adjustmentSnapshot(page);
  if (state?.type !== 'levels') throw new Error('expected a Levels layer after numeric edits');
  const levels = state.params as LevelsParams;
  expect(levels.rgb.inBlack).toBe(64);
  expect(levels.rgb.outWhite).toBe(200);
  expect(levels.rgb.gamma).toBe(1);
  expect(levels.r.gamma).toBe(2);
  expect(levels.g.gamma).toBe(1);

  await saveCloseReopen(page);
  state = await adjustmentSnapshot(page);
  expect(state?.dirty).toBe(false);
  expect(state?.type).toBe('levels');
  if (state?.type !== 'levels') throw new Error('expected a Levels layer after reopening');
  const reopened = state.params as LevelsParams;
  expect(reopened.rgb.inBlack).toBe(64);
  expect(reopened.rgb.outWhite).toBe(200);
  expect(reopened.r.gamma).toBe(2);
  await expect(page.getByTestId('levels-in-black').getByRole('slider')).toHaveAttribute(
    'aria-valuenow',
    '64',
  );
  expect((await centrePixel(page))[0]).toBeGreaterThan(128);
});
