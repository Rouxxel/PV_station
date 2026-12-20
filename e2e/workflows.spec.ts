import { expect, test, type Page } from '@playwright/test';
import type { CurvesParams } from '../src/core/adjustments/types';

// End-to-end user stories: gestures, menus, shortcuts and dialogs drive complete editing flows.
// The virtual file system and store readbacks are test hooks only where a browser cannot perform
// the step (file bytes, exact pixel assertions and crash simulation); the edits themselves go
// through the same UI a user drives.

interface Modules {
  native: typeof import('../src/io/native.ts');
  codec: typeof import('../src/io/imageCodec.ts');
  store: typeof import('../src/state/store.ts');
  documents: typeof import('../src/state/actions/documents.ts');
  history: typeof import('../src/state/actions/history.ts');
  viewport: typeof import('../src/app/canvas/viewportState.ts');
  geometry: typeof import('../src/core/geometry/viewport.ts');
  reference: typeof import('../src/core/compositing/reference.ts');
  autosave: typeof import('../src/io/autosave.ts');
}

interface TestWindow {
  __workflows: Modules & {
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
}

interface Point {
  x: number;
  y: number;
}

interface LayerShape {
  id: string;
  name: string;
  kind: string;
  clipped: boolean;
  children?: LayerShape[];
}

const DOC_W = 48;
const DOC_H = 36;
const RETOUCH_W = 40;
const RETOUCH_H = 30;
const ZOOM = 10;
const PAN = 40;

const BASE_IMAGE_PATH = '/virtual/pictures/composite-base.png';
const PLACE_IMAGE_PATH = '/virtual/pictures/placed-piece.png';
const RETOUCH_IMAGE_PATH = '/virtual/pictures/retouch-source.png';
const EXPORT_PATH = '/virtual/out/workflow-composite.png';
const PROJECT_PATH = '/virtual/projects/workflow-persistence.pvs';

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  // Several flows drag layer rows, canvas handles and sliders back-to-back.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ basePath, placePath, retouchPath, baseW, baseH, retouchW, retouchH }) => {
      const load = async <T>(url: string) => (await import(url)) as T;
      const modules: Modules = {
        native: await load('/src/io/native.ts'),
        codec: await load('/src/io/imageCodec.ts'),
        store: await load('/src/state/store.ts'),
        documents: await load('/src/state/actions/documents.ts'),
        history: await load('/src/state/actions/history.ts'),
        viewport: await load('/src/app/canvas/viewportState.ts'),
        geometry: await load('/src/core/geometry/viewport.ts'),
        reference: await load('/src/core/compositing/reference.ts'),
        autosave: await load('/src/io/autosave.ts'),
      };
      const hooks: TestWindow['__workflows'] = { ...modules, answers: [], requests: [] };
      (window as unknown as TestWindow).__workflows = hooks;
      modules.native.resetVirtualFileSystem();
      modules.native.setDialogResponder((request) => {
        hooks.requests.push(request);
        return hooks.answers.shift() ?? null;
      });

      const base = new Uint8ClampedArray(baseW * baseH * 4);
      for (let y = 0; y < baseH; y++) {
        for (let x = 0; x < baseW; x++) {
          base.set(
            [(x * 17 + y * 5) % 256, (x * 3 + y * 19) % 256, (x * 11 + y * 7) % 256, 255],
            (y * baseW + x) * 4,
          );
        }
      }
      const placedW = 12;
      const placedH = 8;
      const placed = new Uint8ClampedArray(placedW * placedH * 4);
      for (let y = 0; y < placedH; y++) {
        for (let x = 0; x < placedW; x++) {
          placed.set(
            [(x * 41 + y * 9) % 256, (x * 13 + y * 67) % 256, (220 - x * 11 + y * 3) & 255, 255],
            (y * placedW + x) * 4,
          );
        }
      }
      const retouch = new Uint8ClampedArray(retouchW * retouchH * 4);
      for (let y = 0; y < retouchH; y++) {
        for (let x = 0; x < retouchW; x++) {
          const rgba = x < retouchW / 2 ? [210, 42, 30, 255] : [30, 72, 220, 255];
          retouch.set(rgba, (y * retouchW + x) * 4);
        }
      }
      await modules.native.writeFileAtomic(basePath, modules.codec.encodePng(base, baseW, baseH));
      await modules.native.writeFileAtomic(
        placePath,
        modules.codec.encodePng(placed, placedW, placedH),
      );
      await modules.native.writeFileAtomic(
        retouchPath,
        modules.codec.encodePng(retouch, retouchW, retouchH),
      );
    },
    {
      basePath: BASE_IMAGE_PATH,
      placePath: PLACE_IMAGE_PATH,
      retouchPath: RETOUCH_IMAGE_PATH,
      baseW: DOC_W,
      baseH: DOC_H,
      retouchW: RETOUCH_W,
      retouchH: RETOUCH_H,
    },
  );
});

const dialog = (page: Page) => page.getByRole('dialog');
const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const options = (page: Page) => page.locator('[data-slot="options"]');
const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');
const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });
const layerName = (page: Page, name: string) =>
  page.locator('[data-slot="layers"] .layer-row__name').filter({ hasText: name }).first();

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__workflows.answers.push(answer);
  }, path);
}

async function pressShortcut(page: Page, keys: string) {
  if ((await surface(page).count()) > 0) await surface(page).focus();
  else await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

async function settled(page: Page) {
  await page.evaluate(async () => {
    await (window as unknown as TestWindow).__workflows.history.historySettled();
  });
}

async function waitForViewport(page: Page) {
  await page.waitForFunction(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId;
    return id !== null && m.viewport.getViewport(id) !== undefined;
  });
}

/** Uses a large, aligned test viewport so canvas gestures land on exact document coordinates. */
async function setView(page: Page, zoom = ZOOM, pan = PAN) {
  await waitForViewport(page);
  await page.evaluate(
    async ({ z, p }) => {
      const m = (window as unknown as TestWindow).__workflows;
      const state = m.store.getAppStore().getState();
      const id = state.activeDocumentId!;
      const view = m.viewport.getViewport(id)!;
      m.viewport.setViewport(id, { ...view, zoom: z, panX: p, panY: p });
    },
    { z: zoom, p: pan },
  );
  await expect(surface(page)).toBeVisible();
}

async function clientPoint(page: Page, point: Point): Promise<Point> {
  return page.evaluate(async ({ x, y }) => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const id = state.activeDocumentId!;
    const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
    const screen = m.geometry.docToScreen(m.viewport.getViewport(id)!, { x, y });
    return { x: rect.left + screen.x, y: rect.top + screen.y };
  }, point);
}

async function dragCanvas(page: Page, points: Point[]) {
  const client = await Promise.all(points.map((point) => clientPoint(page, point)));
  await page.mouse.move(client[0]!.x, client[0]!.y);
  await page.mouse.down();
  for (const point of client.slice(1)) await page.mouse.move(point.x, point.y, { steps: 6 });
  await page.mouse.up();
}

async function clickCanvas(page: Page, point: Point) {
  const client = await clientPoint(page, point);
  await page.mouse.click(client.x, client.y);
}

async function openImage(page: Page, path: string, tabName: string) {
  await answerNextDialog(page, path);
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(page.getByRole('tab').first()).toContainText(tabName);
  await waitForViewport(page);
}

async function createDocumentViaDialog(page: Page, name: string, width: number, height: number) {
  await pressShortcut(page, 'Control+N');
  await expect(dialog(page).getByRole('heading')).toHaveText('New Document');
  await dialog(page).getByLabel('Name', { exact: true }).fill(name);
  await dialog(page).getByLabel('Width', { exact: true }).fill(String(width));
  await dialog(page).getByLabel('Height', { exact: true }).fill(String(height));
  await dialog(page).getByRole('button', { name: 'Create' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await waitForViewport(page);
}

/** Runs Layer > Layer Mask > `item` (`item` is the menu item id suffix). */
async function layerMaskMenu(page: Page, item: string) {
  await topMenu(page, 'Layer').click();
  await page.getByRole('menuitem', { name: 'Layer Mask' }).hover();
  await page.locator(`[data-item-id="layer.mask.${item}"]`).click();
}

async function createAdjustmentThroughMenu(page: Page, label: 'Curves' | 'HSL') {
  await topMenu(page, 'Layer').click();
  await page.getByRole('menuitem', { name: 'New Adjustment Layer', exact: true }).hover();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

async function fillWithColour(page: Page, colour: string) {
  await pressShortcut(page, 'Shift+F5');
  await expect(dialog(page).getByRole('heading')).toHaveText('Fill');
  await dialog(page).getByTestId('fill-contents').click();
  await page.locator('.layers-panel__blend-option[data-value="color"]').click();
  await dialog(page).getByTestId('fill-color').fill(colour);
  await dialog(page).locator('[data-dialog-primary]').click();
  await expect(dialog(page)).toHaveCount(0);
  await settled(page);
}

async function dragHslHue(page: Page, distance: number) {
  const slider = page.getByTestId('hsl-hue').getByRole('slider');
  await expect(slider).toBeVisible();
  const box = await slider.boundingBox();
  if (!box) throw new Error('HSL hue slider has no bounding box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - distance, { steps: 6 });
  await page.mouse.up();
  await settled(page);
}

async function graphPosition(graph: import('@playwright/test').Locator, x: number, y: number) {
  const geometry = await graph.evaluate((element) => {
    const svg = element as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    return {
      x: rect.left + svg.clientLeft,
      y: rect.top + svg.clientTop,
      width: svg.clientWidth,
      height: svg.clientHeight,
    };
  });
  return {
    x: geometry.x + (geometry.width * x) / 255,
    y: geometry.y + geometry.height * (1 - y / 255),
  };
}

async function clickCurvesPoint(page: Page, x: number, y: number) {
  const graph = page.getByTestId('curves-graph');
  const point = await graphPosition(graph, x, y);
  await page.mouse.click(point.x, point.y);
  await settled(page);
}

async function historyLabels(page: Page) {
  await settled(page);
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return { undo: entry.history.undoLabels(), redo: entry.history.redoLabels() };
  });
}

async function layerTreeShape(page: Page): Promise<LayerShape[]> {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const shape = (layers: typeof entry.doc.layers): LayerShape[] =>
      layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        kind: layer.kind,
        clipped: layer.clipped,
        ...(layer.kind === 'group' ? { children: shape(layer.children) } : {}),
      }));
    return shape(entry.doc.layers);
  });
}

async function selectionAlpha(page: Page): Promise<number[] | null> {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const selection = state.documents[state.activeDocumentId!]!.doc.selection;
    return selection ? Array.from(selection.alpha) : null;
  });
}

/** The document structure, referenced buffers and CPU-composited pixels of the active document. */
async function documentSnapshot(page: Page) {
  await settled(page);
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const { selection, ...withoutSelection } = entry.doc;
    const doc = JSON.parse(JSON.stringify(withoutSelection)) as unknown;
    const selectionData = selection
      ? {
          width: selection.width,
          height: selection.height,
          bounds: { ...selection.bounds },
          alpha: Array.from(selection.alpha),
        }
      : null;
    const refs: string[] = [];
    const visit = (layers: typeof entry.doc.layers): void => {
      for (const layer of layers) {
        if (layer.kind === 'pixel') refs.push(layer.buffer);
        if (layer.mask) refs.push(layer.mask.buffer);
        if (layer.kind === 'group') visit(layer.children);
      }
    };
    visit(entry.doc.layers);
    const buffers: Record<string, number[]> = {};
    for (const ref of refs) buffers[ref] = Array.from(state.bufferStore.get(ref)!);
    return {
      doc,
      selection: selectionData,
      buffers,
      composite: Array.from(
        m.reference.compositeDocument(entry.doc, state.bufferStore).toStraightRgba8(),
      ),
      dirty: entry.dirty,
      filePath: entry.filePath,
    };
  });
}

/**
 * Every document pixel as shown by the real on-screen WebGL canvas. The buffer replacement is a
 * byte-identical copy used only to force one fresh frame, because WebGL does not preserve the
 * drawing buffer between frames.
 */
async function screenComposite(page: Page): Promise<number[]> {
  await settled(page);
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const app = m.store.getAppStore();
    const state = app.getState();
    const id = state.activeDocumentId!;
    const entry = state.documents[id]!;
    const first = state.bufferStore.entries().next();
    if (first.done) throw new Error('document has no buffers');
    const [bufferId, pixels] = first.value;
    const buffers = new Map(state.bufferStore);
    buffers.set(bufferId, pixels.slice());
    app.setState({ bufferStore: buffers });

    const probe = window.__pvCanvas!;
    probe.flush();
    const { canvas } = probe;
    const gl = canvas.getContext('webgl2')!;
    const view = m.viewport.getViewport(id)!;
    const out: number[] = [];
    const pixel = new Uint8Array(4);
    for (let y = 0; y < entry.doc.height; y++) {
      for (let x = 0; x < entry.doc.width; x++) {
        const px = Math.floor(view.panX + (x + 0.5) * view.zoom);
        const py = Math.floor(view.panY + (y + 0.5) * view.zoom);
        gl.readPixels(px, canvas.height - 1 - py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        out.push(...pixel);
      }
    }
    return out;
  });
}

async function waitForFile(page: Page, path: string) {
  await expect
    .poll(() =>
      page.evaluate(async (p) => {
        try {
          await (window as unknown as TestWindow).__workflows.native.readFile(p);
          return true;
        } catch {
          return false;
        }
      }, path),
    )
    .toBe(true);
}

async function groupNamedLayers(page: Page, names: [string, string]) {
  await layerName(page, names[0]).click();
  await layerName(page, names[1]).click({ modifiers: ['Control'] });
  await page.keyboard.press('Control+G');
  await settled(page);
}

async function activeAdjustment(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = entry.doc.layers.find((candidate) => candidate.id === entry.doc.activeLayerId);
    if (!layer || layer.kind !== 'adjustment') return null;
    return {
      clipped: layer.clipped,
      type: layer.adjustment.type,
      params: structuredClone(layer.adjustment.params),
    };
  });
}

async function activeMaskStats(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = entry.doc.layers.find((candidate) => candidate.id === entry.doc.activeLayerId);
    if (!layer?.mask) return null;
    const pixels = state.bufferStore.get(layer.mask.buffer)!;
    return {
      unique: new Set(pixels).size,
      min: Math.min(...pixels),
      max: Math.max(...pixels),
    };
  });
}

test('composite workflow: open, place, transform, mask, clipped curves, group and export', async ({
  page,
}) => {
  await openImage(page, BASE_IMAGE_PATH, 'composite-base');
  await setView(page);

  // File > Place embeds the second image and immediately opens its Free Transform session.
  await answerNextDialog(page, PLACE_IMAGE_PATH);
  await topMenu(page, 'File').click();
  await page.locator('[data-item-id="file.place"]').click();
  await expect(options(page)).toHaveAttribute('data-tool', 'transform');

  // Drag the placed layer's bottom-right transform handle, then commit with Enter.
  await dragCanvas(page, [
    { x: 30, y: 22 },
    { x: 33, y: 24 },
  ]);
  await surface(page).focus();
  await page.keyboard.press('Enter');
  await settled(page);
  await expect(options(page)).toHaveAttribute('data-tool', 'move');
  expect((await historyLabels(page)).undo).toEqual(['Place', 'Free Transform']);

  // Add a reveal-all mask to the placed layer and paint it with a real Gradient-tool drag.
  await layerMaskMenu(page, 'reveal-all');
  await surface(page).focus();
  await page.keyboard.press('g');
  await expect(options(page)).toHaveAttribute('data-tool', 'gradient');
  await dragCanvas(page, [
    { x: 4, y: 18 },
    { x: 44, y: 18 },
  ]);
  await settled(page);
  const mask = await activeMaskStats(page);
  expect(mask).not.toBeNull();
  expect(mask!.unique).toBeGreaterThan(2);
  expect(mask!.min).toBeLessThan(mask!.max);
  expect((await historyLabels(page)).undo).toContain('Gradient');

  // Add Curves above the placed layer, clip it with the Photoshop shortcut and shape the curve.
  await createAdjustmentThroughMenu(page, 'Curves');
  await expect(page.getByTestId('curves-controls')).toBeVisible();
  await page.keyboard.press('Control+Alt+G');
  await settled(page);
  let adjustment = await activeAdjustment(page);
  expect(adjustment).toMatchObject({ clipped: true, type: 'curves' });
  await clickCurvesPoint(page, 128, 190);
  adjustment = await activeAdjustment(page);
  expect(adjustment?.type).toBe('curves');
  if (adjustment?.type !== 'curves') throw new Error('expected the active Curves adjustment');
  expect((adjustment.params as CurvesParams).rgb).toHaveLength(3);

  // Group the image layer and its clipped adjustment through the Layers panel selection UI.
  await groupNamedLayers(page, ['placed-piece', 'Curves']);
  const tree = await layerTreeShape(page);
  const group = tree.find((layer) => layer.kind === 'group');
  expect(group?.children?.map((layer) => layer.name)).toEqual(['placed-piece', 'Curves']);
  expect(group?.children?.[1]?.clipped).toBe(true);

  // Export through File > Export and compare the PNG bytes with the real canvas composite.
  await setView(page, 1, PAN);
  const onScreen = await screenComposite(page);
  await pressShortcut(page, 'Control+Shift+E');
  await expect(dialog(page).getByRole('heading')).toHaveText('Export');
  await answerNextDialog(page, EXPORT_PATH);
  await dialog(page).getByRole('button', { name: 'Export…' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await waitForFile(page, EXPORT_PATH);

  const comparison = await page.evaluate(
    async ({ path, drawn }) => {
      const m = (window as unknown as TestWindow).__workflows;
      const bytes = await m.native.readFile(path);
      const decoded = await m.codec.decodeImage(bytes);
      const state = m.store.getAppStore().getState();
      const entry = state.documents[state.activeDocumentId!]!;
      const cpu = m.reference.compositeDocument(entry.doc, state.bufferStore).toStraightRgba8();
      let worstScreen = 0;
      let worstCpu = 0;
      let minAlpha = 255;
      for (let i = 0; i < cpu.length; i++) {
        worstScreen = Math.max(worstScreen, Math.abs((decoded.pixels[i] ?? 0) - (drawn[i] ?? 0)));
        worstCpu = Math.max(worstCpu, Math.abs((decoded.pixels[i] ?? 0) - (cpu[i] ?? 0)));
      }
      for (let i = 3; i < decoded.pixels.length; i += 4) {
        minAlpha = Math.min(minAlpha, decoded.pixels[i] ?? 0);
      }
      return {
        width: decoded.width,
        height: decoded.height,
        lengths: [decoded.pixels.length, cpu.length, drawn.length],
        worstScreen,
        worstCpu,
        minAlpha,
      };
    },
    { path: EXPORT_PATH, drawn: onScreen },
  );
  expect([comparison.width, comparison.height]).toEqual([DOC_W, DOC_H]);
  expect(comparison.lengths[0]).toBe(comparison.lengths[1]);
  expect(comparison.lengths[1]).toBe(comparison.lengths[2]);
  expect(comparison.minAlpha).toBe(255);
  expect(comparison.worstCpu).toBe(0);
  expect(comparison.worstScreen).toBeLessThanOrEqual(1);
});

test('retouch workflow: wand, expand, fill, HSL, ten undos and ten redos', async ({ page }) => {
  await openImage(page, RETOUCH_IMAGE_PATH, 'retouch-source');
  await setView(page);

  await surface(page).focus();
  await page.keyboard.press('w');
  await expect(options(page)).toHaveAttribute('data-tool', 'magic-wand');
  await clickCanvas(page, { x: 5, y: 15 });
  const wandSelection = await selectionAlpha(page);
  expect(wandSelection).not.toBeNull();
  expect((await historyLabels(page)).undo).toEqual(['Magic Wand']);

  await topMenu(page, 'Select').click();
  await page.getByRole('menuitem', { name: 'Modify' }).hover();
  await page.getByRole('menuitem', { name: 'Expand…' }).click();
  await expect(dialog(page).getByRole('heading')).toHaveText('Expand Selection');
  await page.getByTestId('select-modify-amount').fill('2');
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  const expanded = await selectionAlpha(page);
  expect(expanded).not.toEqual(wandSelection);

  await fillWithColour(page, '#20c080');
  await createAdjustmentThroughMenu(page, 'HSL');
  await expect(page.getByTestId('hsl-controls')).toBeVisible();
  await dragHslHue(page, 100);
  await expect(page.getByTestId('hsl-hue').getByRole('slider')).not.toHaveAttribute(
    'aria-valuenow',
    '0',
  );

  const before = await documentSnapshot(page);
  const beforeHistory = await historyLabels(page);
  expect(beforeHistory.undo.length).toBeGreaterThanOrEqual(5);

  for (let i = 0; i < 10; i++) {
    await surface(page).focus();
    await page.keyboard.press('Control+Z');
    await settled(page);
  }
  const afterUndo = await historyLabels(page);
  expect(afterUndo.undo).toEqual([]);
  expect(afterUndo.redo).toEqual(beforeHistory.undo);

  for (let i = 0; i < 10; i++) {
    await surface(page).focus();
    await page.keyboard.press('Control+Shift+Z');
    await settled(page);
  }
  expect(await documentSnapshot(page)).toEqual(before);
  expect(await historyLabels(page)).toEqual(beforeHistory);
});

test('persistence workflow: selection-built mask, group and adjustment survive save and reopen', async ({
  page,
}) => {
  await createDocumentViaDialog(page, 'Persistence', 40, 30);
  await setView(page);

  // Build the retouch layer through the UI: new layer, marquee selection, colour fill, then
  // commit that selection into a layer mask before deselecting it.
  await page.locator('[data-slot="layers"]').getByRole('button', { name: 'New layer' }).click();
  await surface(page).focus();
  await page.keyboard.press('m');
  await expect(options(page)).toHaveAttribute('data-tool', 'marquee-rect');
  await dragCanvas(page, [
    { x: 5, y: 5 },
    { x: 22, y: 19 },
  ]);
  await settled(page);
  expect(await selectionAlpha(page)).not.toBeNull();
  await fillWithColour(page, '#d84820');
  await layerMaskMenu(page, 'from-selection');
  await pressShortcut(page, 'Control+D');
  await settled(page);
  expect(await selectionAlpha(page)).toBeNull();

  await createAdjustmentThroughMenu(page, 'HSL');
  await expect(page.getByTestId('hsl-controls')).toBeVisible();
  await dragHslHue(page, 80);
  await groupNamedLayers(page, ['Layer 1', 'HSL']);
  const tree = await layerTreeShape(page);
  const group = tree.find((layer) => layer.kind === 'group');
  expect(group?.children?.map((layer) => layer.name)).toEqual(['Layer 1', 'HSL']);
  expect(group?.children?.some((layer) => layer.kind === 'adjustment')).toBe(true);

  await answerNextDialog(page, PROJECT_PATH);
  await pressShortcut(page, 'Control+S');
  await expect(saveCell(page)).toHaveText('SAVED');
  const before = await documentSnapshot(page);

  await pressShortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await answerNextDialog(page, PROJECT_PATH);
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await waitForViewport(page);

  expect(await documentSnapshot(page)).toEqual(before);
});

test('recovery workflow: a painted edit autosaves, survives a crash and restores exactly', async ({
  page,
}) => {
  await createDocumentViaDialog(page, 'Recovery', 32, 24);
  await setView(page);

  await surface(page).focus();
  await page.keyboard.press('b');
  await expect(options(page)).toHaveAttribute('data-tool', 'brush');
  const size = options(page).getByRole('spinbutton', { name: 'Size', exact: true });
  await size.click();
  await size.fill('6');
  await size.press('Enter');
  await surface(page).focus();
  await dragCanvas(page, [
    { x: 4, y: 12 },
    { x: 28, y: 12 },
  ]);
  await settled(page);
  expect((await historyLabels(page)).undo).toEqual(['Brush']);

  const before = await documentSnapshot(page);
  const docId = await page.evaluate(() => {
    const m = (window as unknown as TestWindow).__workflows;
    return m.store.getAppStore().getState().activeDocumentId!;
  });
  await page.evaluate(async () => {
    await (window as unknown as TestWindow).__workflows.autosave.autosaveNow();
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const m = (window as unknown as TestWindow).__workflows;
        return (await m.autosave.readRecoveryIndex()).map((entry) => entry.name);
      }),
    )
    .toEqual(['Recovery']);

  // Same in-place crash idiom as the recovery spec: keep the copy, lose the document state,
  // flush the close-time cleanup, then put the copy back and run startup recovery again.
  await page.evaluate(async (id) => {
    const m = (window as unknown as TestWindow).__workflows;
    const paths = [`/virtual/app-data/recovery/${id}.pvs`, '/virtual/app-data/recovery/index.json'];
    const kept = await Promise.all(paths.map((path) => m.native.readFile(path)));
    m.documents.closeDocument(id);
    await m.autosave.flushAutosave();
    await Promise.all(paths.map((path, index) => m.native.writeFileAtomic(path, kept[index]!)));
  }, docId);
  await expect(page.getByRole('tab')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as TestWindow).__workflows.autosave.checkRecovery());
  await expect(dialog(page).getByRole('heading')).toHaveText('Recover documents');
  await dialog(page)
    .getByRole('button', { name: /^Restore / })
    .first()
    .click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole('tab')).toHaveCount(1);
  await waitForViewport(page);

  expect(await documentSnapshot(page)).toEqual(before);
});
