import { expect, test, type Page } from '@playwright/test';

// Edit > Free Transform (PRD §2.4): numeric and handle adjustments re-sample the untouched source,
// Enter commits one resample as one undoable step, Esc leaves the pixels byte-identical, and with
// a selection only the selected pixels move. The page imports the app's own modules from the dev
// server (the same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type SelectionActions = typeof import('../../src/state/actions/selection.ts');
type SelectionCore = typeof import('../../src/core/selection/selection.ts');
type TransformActions = typeof import('../../src/state/actions/transform.ts');
type TransformCore = typeof import('../../src/core/geometry/transform.ts');
type ResampleCore = typeof import('../../src/core/geometry/resample.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type Document = import('../../src/core/document/types.ts').Document;
type Fields = import('../../src/core/geometry/transform.ts').TransformFields;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
const ZOOM = 10;
const PAN = 40;
const TOLERANCE = 2;

/** The content block of the fixture: document columns 14..25, rows 10..19. */
const BLOCK = { x: 14, y: 10, width: 12, height: 10 };

interface Point {
  x: number;
  y: number;
}

/** Pixel (x, y) = [x * 6, y * 8, 99, 255]: every pixel distinct. */
function gradient(): number[] {
  const out: number[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out.push(x * 6, y * 8, 99, 255);
  return out;
}

/** A varied opaque block (BLOCK) on a transparent layer. */
function block(): number[] {
  const out: number[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inside =
        x >= BLOCK.x && x < BLOCK.x + BLOCK.width && y >= BLOCK.y && y < BLOCK.y + BLOCK.height;
      out.push(
        ...(inside ? [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256, 255] : [0, 0, 0, 0]),
      );
    }
  }
  return out;
}

/** Opens a W×H document with one document-sized pixel layer at 1000 % and returns its id. */
async function openFixture(page: Page, pixels: number[]): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, px }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'transform-fixture',
        name: 'Transform',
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
      return documents.openLoadedDocument({
        doc,
        name: 'Transform',
        filePath: 'C:/transform.pvs',
        buffers: new Map([['buf-layer', new Uint8ClampedArray(px)]]),
      });
    },
    { w: W, h: H, px: pixels },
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

async function selectRect(page: Page, x0: number, y0: number, x1: number, y1: number) {
  const ok = await page.evaluate(
    async ({ w, h, r }) => {
      const core = (await import('/src/core/selection/selection.ts' as string)) as SelectionCore;
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActions;
      const alpha = new Uint8Array(w * h);
      const [x0, y0, x1, y1] = r;
      for (let y = y0; y < y1; y++) alpha.fill(255, y * w + x0, y * w + x1);
      return actions.setSelection(core.selectionFromAlpha(w, h, alpha));
    },
    { w: W, h: H, r: [x0, y0, x1, y1] as const },
  );
  expect(ok).toBe(true);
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

async function layerPixels(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return [...store.getAppStore().getState().bufferStore.get('buf-layer')!];
  });
}

async function historyState(page: Page) {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      undoLabel: entry.history.undoLabel,
      selectionBounds: entry.doc.selection?.bounds ?? null,
      tool: state.activeToolId,
    };
  });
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

/** Sets transform options one at a time, as successive edits in the options bar would. */
async function setOptions(page: Page, edits: [string, number][]) {
  await page.evaluate(async (list) => {
    const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
    for (const [key, value] of list) registry.setToolOption('transform', key, value);
  }, edits);
}

async function sessionFields(page: Page): Promise<Fields | null> {
  return page.evaluate(async () => {
    const t = (await import('/src/state/actions/transform.ts' as string)) as TransformActions;
    return t.transformState()?.fields ?? null;
  });
}

/** Opens Free Transform with Ctrl+T on the focused canvas. */
async function freeTransform(page: Page) {
  await surface(page).focus();
  await page.keyboard.press('Control+t');
  await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'transform');
}

/**
 * The layer as one direct transform of the block: an independent CPU computation (core
 * `resample` with `transformMatrix`) over a transparent layer, as straight RGBA8.
 */
async function directTransform(page: Page, fields: Fields): Promise<number[]> {
  return page.evaluate(
    async ({ w, h, f, src, rect }) => {
      const core = (await import('/src/core/geometry/transform.ts' as string)) as TransformCore;
      const r = (await import('/src/core/geometry/resample.ts' as string)) as ResampleCore;
      const crop = new Uint8ClampedArray(rect.width * rect.height * 4);
      for (let y = 0; y < rect.height; y++) {
        const from = ((rect.y + y) * w + rect.x) * 4;
        crop.set(src.slice(from, from + rect.width * 4), y * rect.width * 4);
      }
      const inverse = r.multiplyMat3(
        r.translateMap(-rect.x, -rect.y),
        r.invertMat3(core.transformMatrix(rect, f)),
      );
      return [...r.resample(crop, rect.width, rect.height, w, h, inverse, 'bicubic')];
    },
    { w: W, h: H, f: fields, src: block(), rect: BLOCK },
  );
}

/** Same scale steps, each resampled from the previous result (what a naive editor does). */
async function accumulatedTransform(page: Page, steps: [number, number][]): Promise<number[]> {
  return page.evaluate(
    async ({ w, h, src, rect, list }) => {
      const r = (await import('/src/core/geometry/resample.ts' as string)) as ResampleCore;
      let pixels: Uint8ClampedArray = new Uint8ClampedArray(src);
      let [psx, psy] = [1, 1];
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      for (const [sx, sy] of list) {
        const step = r.scaleMap(sx / psx, sy / psy, { x: cx, y: cy });
        pixels = r.resample(pixels, w, h, w, h, r.invertMat3(step), 'bicubic');
        [psx, psy] = [sx, sy];
      }
      return [...pixels];
    },
    { w: W, h: H, src: block(), rect: BLOCK, list: steps },
  );
}

function maxDifference(a: number[], b: number[]): number {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

function pixel(pixels: number[], x: number, y: number): number[] {
  const i = (y * W + x) * 4;
  return pixels.slice(i, i + 4);
}

/** The on-screen colour at the centre of document pixel (x, y) while a session is open. */
async function screenPixel(page: Page, id: string, x: number, y: number): Promise<number[]> {
  const client = await clientPoint(page, id, x + 0.5, y + 0.5);
  return page.evaluate(
    async ({ cx, cy }) => {
      // A frame is only drawn when something changed: re-apply the session's fields.
      const t = (await import('/src/state/actions/transform.ts' as string)) as TransformActions;
      t.setTransformFields(t.transformState()!.fields);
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

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test('ten scale adjustments then Enter equal one direct transform (no accumulated resampling)', async ({
  page,
}) => {
  const id = await openFixture(page, block());
  await freeTransform(page);
  // Free Transform is a mode, not a toolbar tool.
  await expect(page.locator('[data-slot="toolbar"] [data-tool="transform"]')).toHaveCount(0);
  const options = page.locator('[data-slot="options"]');
  await expect(options.getByRole('button', { name: 'Commit transform' })).toBeVisible();
  await expect(options.getByRole('button', { name: 'Cancel transform' })).toBeVisible();
  await expect(options.getByRole('spinbutton', { name: 'W' })).toHaveValue(/100/);

  const steps: [number, number][] = [
    [1.1, 1],
    [1.1, 0.9],
    [0.8, 0.9],
    [0.8, 1.3],
    [1.7, 1.3],
    [1.7, 0.7],
    [1.35, 0.7],
    [1.35, 1.45],
    [1.5, 1.45],
    [1.5, 1.25],
  ];
  const edits: [string, number][] = [];
  for (let i = 0; i < steps.length; i++) {
    const [sx, sy] = steps[i]!;
    const [px, py] = i === 0 ? [1, 1] : steps[i - 1]!;
    if (sx !== px) edits.push(['w', sx * 100]);
    if (sy !== py) edits.push(['h', sy * 100]);
  }
  expect(edits).toHaveLength(10);
  await setOptions(page, edits);
  const fields = (await sessionFields(page))!;
  expect(fields.scaleX).toBeCloseTo(1.5, 10);
  expect(fields.scaleY).toBeCloseTo(1.25, 10);
  // The store still holds the untouched layer while the session is open.
  expect(await layerPixels(page)).toEqual(block());

  const expected = await directTransform(page, fields);
  // The live preview (GPU, from the untouched source) shows the final transform.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  for (const [x, y] of [
    [20, 15],
    [13, 10],
    [26, 19],
  ] as const) {
    expect(pixel(expected, x, y)[3]).toBe(255);
    const shown = await screenPixel(page, id, x, y);
    shown.forEach((v, k) => expect(Math.abs(v - pixel(expected, x, y)[k]!)).toBeLessThanOrEqual(2));
  }

  await surface(page).focus();
  await page.keyboard.press('Enter');
  await settled(page);
  const committed = await layerPixels(page);
  expect(maxDifference(committed, expected)).toBeLessThanOrEqual(TOLERANCE);
  // Resampling each step from the previous result drifts well past the tolerance.
  const accumulated = await accumulatedTransform(page, steps);
  expect(maxDifference(accumulated, expected)).toBeGreaterThan(TOLERANCE * 4);

  const state = await historyState(page);
  expect(state.undoLabel).toBe('Free Transform');
  // The session ended and the previous tool is back.
  expect(state.tool).toBe('move');
  await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'move');
});

test('Esc after handle drags and numeric edits leaves the pixels byte-identical', async ({
  page,
}) => {
  const id = await openFixture(page, block());
  const before = await layerPixels(page);
  const labelBefore = (await historyState(page)).undoLabel;
  // This test checks exact drag deltas, not snapping; at 1000 % the document centre is within
  // the six-screen-pixel snap threshold of the small drag below.
  await page.evaluate(async () => {
    const storeModule = (await import('/src/state/store.ts' as string)) as StoreModule;
    const store = storeModule.getAppStore();
    store.setState({ ui: { ...store.getState().ui, snap: false } });
  });
  await freeTransform(page);
  // Drag the bottom-right corner handle out (proportional), then the box itself, then rotate.
  await mouseDrag(page, id, [
    { x: BLOCK.x + BLOCK.width, y: BLOCK.y + BLOCK.height },
    { x: BLOCK.x + BLOCK.width + 6, y: BLOCK.y + BLOCK.height + 4 },
  ]);
  const scaled = (await sessionFields(page))!;
  expect(scaled.scaleX).toBeGreaterThan(1.2);
  expect(scaled.scaleX).toBeCloseTo(scaled.scaleY, 10);
  await expect(
    page.locator('[data-slot="options"]').getByRole('spinbutton', { name: 'W' }),
  ).not.toHaveValue(/^100/);
  await mouseDrag(page, id, [
    { x: 20.5, y: 15.5 },
    { x: 17.5, y: 13.5 },
  ]);
  const moved = (await sessionFields(page))!;
  expect(moved.x).toBeCloseTo(scaled.x - 3, 1);
  expect(moved.y).toBeCloseTo(scaled.y - 2, 1);
  await setOptions(page, [['angle', 30]]);
  expect((await sessionFields(page))!.angle).toBeCloseTo(30, 10);

  await surface(page).focus();
  await page.keyboard.press('Escape');
  await settled(page);
  expect(await sessionFields(page)).toBeNull();
  expect(await layerPixels(page)).toEqual(before);
  const state = await historyState(page);
  expect(state.undoLabel).toBe(labelBefore);
  expect(state.tool).toBe('move');
});

test('undo after a committed transform restores byte-identical pixels', async ({ page }) => {
  await openFixture(page, block());
  const before = await layerPixels(page);
  await freeTransform(page);
  await setOptions(page, [
    ['angle', 30],
    ['w', 80],
    ['x', 15],
  ]);
  // The ✓ button commits too.
  await page
    .locator('[data-slot="options"]')
    .getByRole('button', { name: 'Commit transform' })
    .click();
  await settled(page);
  const after = await layerPixels(page);
  expect(after).not.toEqual(before);
  expect((await historyState(page)).undoLabel).toBe('Free Transform');
  await undo(page);
  expect(await layerPixels(page)).toEqual(before);
});

test('with a selection only the selected pixels transform, and the selection follows', async ({
  page,
}) => {
  await openFixture(page, gradient());
  await selectRect(page, 4, 4, 10, 8);
  const before = await layerPixels(page);
  await freeTransform(page);
  // Move the 6×4 selected block 16 px right and 10 px down (centre 7,6 → 23,16), scale 1:1.
  await setOptions(page, [
    ['x', 23],
    ['y', 16],
  ]);
  await surface(page).focus();
  await page.keyboard.press('Enter');
  await settled(page);
  const after = await layerPixels(page);
  const bad: string[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inSource = x >= 4 && x < 10 && y >= 4 && y < 8;
      const inTarget = x >= 20 && x < 26 && y >= 14 && y < 18;
      const expected = inTarget
        ? pixel(before, x - 16, y - 10)
        : inSource
          ? [0, 0, 0, 0]
          : pixel(before, x, y);
      const actual = pixel(after, x, y);
      if (actual.some((v, k) => Math.abs(v - expected[k]!) > TOLERANCE)) bad.push(`${x},${y}`);
    }
  }
  expect(bad).toEqual([]);
  const state = await historyState(page);
  expect(state.undoLabel).toBe('Free Transform');
  expect(state.selectionBounds).toEqual({ x: 20, y: 14, width: 6, height: 4 });

  await undo(page);
  expect(await layerPixels(page)).toEqual(before);
  expect((await historyState(page)).selectionBounds).toEqual({ x: 4, y: 4, width: 6, height: 4 });
});

test('Edit > Transform > Flip Horizontal flips the layer content as one step', async ({ page }) => {
  await openFixture(page, block());
  const before = await layerPixels(page);
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Transform', exact: true }).hover();
  await page.locator('[data-item-id="edit.transform.flip-horizontal"]').click();
  await settled(page);
  const after = await layerPixels(page);
  const bad: string[] = [];
  for (let y = BLOCK.y; y < BLOCK.y + BLOCK.height; y++) {
    for (let x = BLOCK.x; x < BLOCK.x + BLOCK.width; x++) {
      const mirrored = 2 * BLOCK.x + BLOCK.width - 1 - x;
      if (pixel(after, x, y).some((v, k) => v !== pixel(before, mirrored, y)[k])) {
        bad.push(`${x},${y}`);
      }
    }
  }
  expect(bad).toEqual([]);
  expect((await historyState(page)).undoLabel).toBe('Free Transform');
});
