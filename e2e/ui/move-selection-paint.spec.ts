import { expect, test, type Page } from '@playwright/test';

// Selection-aware Brush/Eraser and the Move tool (PRD §2.4, §2.5). The page imports the app's own
// modules from the dev server (the same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type SelectionActions = typeof import('../../src/state/actions/selection.ts');
type SelectionCore = typeof import('../../src/core/selection/selection.ts');
type PaintModule = typeof import('../../src/state/actions/paint.ts');
type MoveModule = typeof import('../../src/state/actions/move.ts');
type DabsModule = typeof import('../../src/core/brush/dabs.ts');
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
const TOLERANCE = 2;

interface Point {
  x: number;
  y: number;
}

interface Fixture {
  /** Layer size and placement (document is always W×H). */
  width?: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
  /** Straight RGBA, layer-sized. */
  pixels: number[];
}

/** Pixel (x, y) = [x * 6, y * 8, 99, 255]: every pixel distinct. */
function gradient(width = W, height = H): number[] {
  const out: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out.push(x * 6, y * 8, 99, 255);
  return out;
}

function solid(rgba: number[], width = W, height = H): number[] {
  return Array.from({ length: width * height }, () => rgba).flat();
}

/** Opens a W×H document with one pixel layer at 1000 % and returns its id. */
async function openFixture(page: Page, fixture: Fixture): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, f }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const width = f.width ?? w;
      const height = f.height ?? h;
      const doc: Document = {
        id: 'move-fixture',
        name: 'Move',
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
            width,
            height,
            offsetX: f.offsetX ?? 0,
            offsetY: f.offsetY ?? 0,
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
        name: 'Move',
        filePath: 'C:/move.pvs',
        buffers: new Map([['buf-layer', new Uint8ClampedArray(f.pixels)]]),
      });
    },
    { w: W, h: H, f: fixture },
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

/** Sets the selection to a document-sized coverage computed per pixel by `columns[x]`. */
async function selectColumns(page: Page, columns: number[]): Promise<void> {
  const ok = await page.evaluate(
    async ({ w, h, cols }) => {
      const core = (await import('/src/core/selection/selection.ts' as string)) as SelectionCore;
      const actions = (await import(
        '/src/state/actions/selection.ts' as string
      )) as SelectionActions;
      const alpha = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) alpha[y * w + x] = cols[x] ?? 0;
      return actions.setSelection(core.selectionFromAlpha(w, h, alpha));
    },
    { w: W, h: H, cols: columns },
  );
  expect(ok).toBe(true);
}

/** Selects the document rectangle [x0, x1) × [y0, y1) fully. */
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

/** A mouse drag through document points (pixel centres keep the deltas whole). */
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

async function layerState(page: Page) {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = entry.doc.layers[0]!;
    return {
      offset: layer.kind === 'pixel' ? [layer.offsetX, layer.offsetY] : null,
      selectionBounds: entry.doc.selection?.bounds ?? null,
      undoLabel: entry.history.undoLabel,
      canUndo: entry.history.canUndo,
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

/** The active document's composite from a headless GPU renderer, straight RGBA8. */
async function gpuComposite(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const { Renderer } = (await import('/src/render/renderer.ts' as string)) as RendererModule;
    const state = store.getAppStore().getState();
    const renderer = new Renderer({ passes: [] });
    try {
      renderer.attach(document.createElement('canvas'));
      renderer.setDocument(state.documents[state.activeDocumentId!]!.doc, state.bufferStore);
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

function pixel(pixels: number[], x: number, y: number, width = W): number[] {
  const i = (y * width + x) * 4;
  return pixels.slice(i, i + 4);
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('selection-aware painting', () => {
  test('a brush stroke across the selection edge leaves unselected pixels untouched', async ({
    page,
  }) => {
    const id = await openFixture(page, { pixels: gradient() });
    // Columns 0..19 selected, 20..39 not.
    await selectColumns(
      page,
      Array.from({ length: W }, (_, x) => (x < 20 ? 255 : 0)),
    );
    const before = await layerPixels(page);
    await setForeground(page, '#ff00ff');
    await page.keyboard.press('b');
    await setOptions(page, 'brush', { size: 8, hardness: 100 });
    await mouseDrag(page, id, [
      { x: 4, y: 15 },
      { x: 36, y: 15 },
    ]);
    const after = await layerPixels(page);
    const changedOutside: string[] = [];
    let changedInside = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const same = pixel(after, x, y).every((v, k) => v === pixel(before, x, y)[k]);
        if (x >= 20 && !same) changedOutside.push(`${x},${y}`);
        if (x < 20 && !same) changedInside++;
      }
    }
    expect(changedOutside).toEqual([]);
    expect(changedInside).toBeGreaterThan(50);
    expect(pixel(after, 10, 15)).toEqual([255, 0, 255, 255]);

    await undo(page);
    expect(await layerPixels(page)).toEqual(before);
  });

  test('the eraser respects the selection too', async ({ page }) => {
    const id = await openFixture(page, { pixels: solid([200, 40, 10, 255]) });
    await selectRect(page, 0, 0, W, 15);
    await page.keyboard.press('e');
    await setOptions(page, 'eraser', { size: 12 });
    await mouseDrag(page, id, [
      { x: 20, y: 5 },
      { x: 20, y: 25 },
    ]);
    const after = await layerPixels(page);
    expect(pixel(after, 20, 10)[3]).toBe(0);
    expect(pixel(after, 20, 20)).toEqual([200, 40, 10, 255]);
  });

  for (const target of ['layer', 'mask'] as const) {
    test(`partial selection alpha scales the stroke on a ${target} like referenceStroke`, async ({
      page,
    }) => {
      // An offset, smaller layer so document → layer space is exercised.
      const layerSize = { width: 32, height: 24, offsetX: 5, offsetY: 3 };
      await openFixture(page, { ...layerSize, pixels: gradient(32, 24) });
      // Coverage ramps 0 → 255 across the document.
      await selectColumns(
        page,
        Array.from({ length: W }, (_, x) => Math.round((x / (W - 1)) * 255)),
      );
      const result = await page.evaluate(
        async ({ kind, w, h }) => {
          const store = (await import('/src/state/store.ts' as string)) as StoreModule;
          const paint = (await import('/src/state/actions/paint.ts' as string)) as PaintModule;
          const dabs = (await import('/src/core/brush/dabs.ts' as string)) as DabsModule;
          const { Renderer } = (await import(
            '/src/render/renderer.ts' as string
          )) as RendererModule;
          const app = store.getAppStore();
          if (kind === 'mask') {
            // Give the layer a document-sized mask filled with mid grey and target it.
            const state = app.getState();
            const docId = state.activeDocumentId!;
            const entry = state.documents[docId]!;
            const layers = entry.doc.layers.map((l) => ({
              ...l,
              mask: { buffer: 'buf-mask', enabled: true },
            }));
            app.setState({
              bufferStore: new Map(state.bufferStore).set(
                'buf-mask',
                new Uint8Array(w * h).fill(180),
              ),
              documents: {
                ...state.documents,
                [docId]: { ...entry, doc: { ...entry.doc, layers } },
              },
            });
          }
          const state = app.getState();
          const doc = state.documents[state.activeDocumentId!]!.doc;
          const layer = doc.layers[0]!;
          if (layer.kind !== 'pixel') throw new Error('fixture layer is not a pixel layer');
          const renderer = new Renderer({ passes: [] });
          renderer.attach(document.createElement('canvas'));
          renderer.setDocument(doc, state.bufferStore);
          try {
            const brush = {
              size: 14,
              hardness: 0.4,
              opacity: 0.85,
              flow: 0.7,
              pressureSize: false,
              pressureOpacity: false,
            };
            const points = [
              { x: 2, y: 8, pressure: 1 },
              { x: 38, y: 12, pressure: 1 },
              { x: 20, y: 22, pressure: 1 },
            ];
            const color: [number, number, number] = [30, 220, 120];
            const ok = paint.beginStroke({
              renderer,
              mode: 'paint',
              brush,
              color,
              target: kind,
            });
            if (!ok) throw new Error('stroke refused');
            const bufferId = kind === 'mask' ? 'buf-mask' : layer.buffer;
            const before = state.bufferStore.get(bufferId)!;
            paint.strokeTo(points);
            await paint.endStroke();
            const after = app.getState().bufferStore.get(bufferId)!;
            // CPU oracle: the same dabs in target pixels, the selection cut out the same way.
            const offset =
              kind === 'mask' ? { x: 0, y: 0 } : { x: layer.offsetX, y: layer.offsetY };
            const size =
              kind === 'mask'
                ? { width: w, height: h }
                : { width: layer.width, height: layer.height };
            const strokeDabs = dabs.strokeDabs(
              points.map((p) => ({ ...p, x: p.x - offset.x, y: p.y - offset.y })),
              { ...brush, spacing: 0.1 },
            );
            const clip = paint.selectionClip(doc.selection!, {
              ...size,
              offsetX: offset.x,
              offsetY: offset.y,
            });
            const cpu = dabs.referenceStroke(
              { ...size, channels: kind === 'mask' ? 1 : 4, data: before },
              strokeDabs,
              { hardness: brush.hardness, opacity: brush.opacity, mode: 'paint', color, clip },
            );
            return {
              gpu: Array.from(after),
              cpu: Array.from(cpu),
              before: Array.from(before),
              clip: Array.from(clip),
            };
          } finally {
            renderer.dispose();
          }
        },
        { kind: target, w: W, h: H },
      );
      const channels = target === 'mask' ? 1 : 4;
      const bad: string[] = [];
      let partial = 0;
      for (let i = 0; i < result.gpu.length; i++) {
        const p = Math.floor(i / channels);
        if (Math.abs(result.gpu[i]! - result.cpu[i]!) > TOLERANCE) {
          bad.push(`${i}: gpu ${result.gpu[i]} cpu ${result.cpu[i]}`);
        }
        if (result.clip[p] === 0 && result.gpu[i] !== result.before[i]) {
          bad.push(`${i}: changed at selection alpha 0`);
        }
        const clipValue = result.clip[p]!;
        if (clipValue > 0 && clipValue < 255 && result.gpu[i] !== result.before[i]) partial++;
      }
      expect(bad.slice(0, 20)).toEqual([]);
      expect(partial).toBeGreaterThan(50);
    });
  }
});

test.describe('Move tool', () => {
  test('V drags the active layer without a selection: offset, canvas and undo', async ({
    page,
  }) => {
    // A red block at document columns 5..9, rows 5..9 on a transparent layer.
    const pixels = solid([0, 0, 0, 0]);
    for (let y = 5; y < 10; y++)
      for (let x = 5; x < 10; x++) pixels.splice((y * W + x) * 4, 4, 255, 0, 0, 255);
    const id = await openFixture(page, { pixels });
    const compositeBefore = await gpuComposite(page);
    await page.keyboard.press('v');
    await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'move');
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    await mouseDrag(page, id, [
      { x: 7.5, y: 7.5 },
      { x: 12.5, y: 10.5 },
      { x: 17.5, y: 9.5 },
    ]);
    const moved = await layerState(page);
    expect(moved.offset).toEqual([10, 2]);
    expect(moved.undoLabel).toBe('Move');
    expect(await layerPixels(page)).toEqual(pixels);
    const composite = await gpuComposite(page);
    expect(pixel(composite, 17, 9)).toEqual([255, 0, 0, 255]);
    expect(pixel(composite, 7, 7)).toEqual([0, 0, 0, 0]);
    expect(await screenPixel(page, id, 17, 9)).toEqual([255, 0, 0, 255]);

    await undo(page);
    expect((await layerState(page)).offset).toEqual([0, 0]);
    expect(await gpuComposite(page)).toEqual(compositeBefore);
    expect(await screenPixel(page, id, 7, 7)).toEqual([255, 0, 0, 255]);
  });

  test('dragging a selection moves its pixels, leaves transparency and undoes exactly', async ({
    page,
  }) => {
    const id = await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    await page.keyboard.press('v');
    await mouseDrag(page, id, [
      { x: 6.5, y: 5.5 },
      { x: 16.5, y: 8.5 },
      { x: 18.5, y: 11.5 },
    ]);
    // The pixels float until Enter commits them.
    await page.keyboard.press('Enter');
    await settled(page);
    const after = await layerPixels(page);
    const state = await layerState(page);
    expect(state.undoLabel).toBe('Move Selection');
    expect(state.offset).toEqual([0, 0]);
    expect(state.selectionBounds).toEqual({ x: 16, y: 10, width: 6, height: 4 });
    const bad: string[] = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inSource = x >= 4 && x < 10 && y >= 4 && y < 8;
        const inTarget = x >= 16 && x < 22 && y >= 10 && y < 14;
        const expected = inTarget
          ? pixel(before, x - 12, y - 6)
          : inSource
            ? [0, 0, 0, 0]
            : pixel(before, x, y);
        if (pixel(after, x, y).some((v, k) => v !== expected[k])) bad.push(`${x},${y}`);
      }
    }
    expect(bad).toEqual([]);

    await undo(page);
    expect(await layerPixels(page)).toEqual(before);
    expect((await layerState(page)).selectionBounds).toEqual({ x: 4, y: 4, width: 6, height: 4 });
  });

  test('partially selected pixels are split between the source and the moved copy', async ({
    page,
  }) => {
    await openFixture(page, { pixels: solid([0, 0, 255, 255]) });
    // Column 2 selected at 40 %.
    await selectColumns(
      page,
      Array.from({ length: W }, (_, x) => (x === 2 ? 102 : 0)),
    );
    await page.evaluate(async () => {
      const move = (await import('/src/state/actions/move.ts' as string)) as MoveModule;
      await move.nudge(10, 0);
    });
    const after = await layerPixels(page);
    expect(pixel(after, 2, 5)).toEqual([0, 0, 255, 153]);
    expect(pixel(after, 12, 5)).toEqual([0, 0, 255, 255]);
  });

  test('nudge moves the layer by whole pixels, one step each, and floats selected pixels', async ({
    page,
  }) => {
    await openFixture(page, { pixels: gradient() });
    const before = await layerPixels(page);
    const offsets = await page.evaluate(async () => {
      const move = (await import('/src/state/actions/move.ts' as string)) as MoveModule;
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const offset = () => {
        const state = store.getAppStore().getState();
        const layer = state.documents[state.activeDocumentId!]!.doc.layers[0]!;
        return layer.kind === 'pixel' ? [layer.offsetX, layer.offsetY] : null;
      };
      await move.nudge(1, 0);
      const first = offset();
      await move.nudge(0, 10);
      return [first, offset()];
    });
    expect(offsets).toEqual([
      [1, 0],
      [1, 10],
    ]);
    await undo(page);
    expect((await layerState(page)).offset).toEqual([1, 0]);
    await undo(page);
    expect((await layerState(page)).offset).toEqual([0, 0]);

    await selectRect(page, 0, 0, 2, 2);
    await page.evaluate(async () => {
      const move = (await import('/src/state/actions/move.ts' as string)) as MoveModule;
      await move.nudge(-1, 0);
      await move.nudge(10, 0);
    });
    const after = await layerPixels(page);
    // -1 carries column 0 past the canvas edge; the float keeps it, so +10 brings both columns
    // back: net +9.
    expect(pixel(after, 9, 0)).toEqual(pixel(before, 0, 0));
    expect(pixel(after, 10, 0)).toEqual(pixel(before, 1, 0));
    expect(pixel(after, 0, 0)).toEqual([0, 0, 0, 0]);
    expect((await layerState(page)).selectionBounds).toEqual({ x: 9, y: 0, width: 2, height: 2 });
  });

  test('arrow nudges float the selected pixels until Enter commits one step', async ({ page }) => {
    await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    // Making the selection is itself a step: the float must add exactly one on top of it.
    const baseline = (await layerState(page)).undoLabel;
    await page.keyboard.press('v');
    // Right 3 (covering columns 10..12), then left 1: column 12 was only covered in passing.
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft']) {
      await page.keyboard.press(key);
    }
    await settled(page);
    expect((await layerState(page)).undoLabel).toBe(baseline);
    await page.keyboard.press('Enter');
    await settled(page);
    const state = await layerState(page);
    expect(state.undoLabel).toBe('Move Selection');
    expect(state.selectionBounds).toEqual({ x: 6, y: 4, width: 6, height: 4 });
    const after = await layerPixels(page);
    const bad: string[] = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inSource = x >= 4 && x < 10 && y >= 4 && y < 8;
        const inTarget = x >= 6 && x < 12 && y >= 4 && y < 8;
        const expected = inTarget
          ? pixel(before, x - 2, y)
          : inSource
            ? [0, 0, 0, 0]
            : pixel(before, x, y);
        if (pixel(after, x, y).some((v, k) => v !== expected[k])) bad.push(`${x},${y}`);
      }
    }
    expect(bad).toEqual([]);

    await undo(page);
    expect(await layerPixels(page)).toEqual(before);
    const undone = await layerState(page);
    expect(undone.undoLabel).toBe(baseline);
    expect(undone.selectionBounds).toEqual({ x: 4, y: 4, width: 6, height: 4 });
  });

  test('Escape drops the whole float and restores the original', async ({ page }) => {
    const id = await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    // Making the selection is itself a step: the float must add exactly one on top of it.
    const baseline = (await layerState(page)).undoLabel;
    await page.keyboard.press('v');
    await page.keyboard.press('ArrowRight');
    await mouseDrag(page, id, [
      { x: 6.5, y: 5.5 },
      { x: 9.5, y: 8.5 },
    ]);
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Escape');
    await settled(page);
    expect(await layerPixels(page)).toEqual(before);
    const state = await layerState(page);
    expect(state.undoLabel).toBe(baseline);
    expect(state.selectionBounds).toEqual({ x: 4, y: 4, width: 6, height: 4 });
  });

  test('switching tools commits the float as one step', async ({ page }) => {
    await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    // Making the selection is itself a step: the float must add exactly one on top of it.
    const baseline = (await layerState(page)).undoLabel;
    await page.keyboard.press('v');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('b');
    await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'brush');
    await settled(page);
    const state = await layerState(page);
    expect(state.undoLabel).toBe('Move Selection');
    expect(pixel(await layerPixels(page), 4, 9)).toEqual(pixel(before, 4, 7));
    await undo(page);
    expect(await layerPixels(page)).toEqual(before);
    expect((await layerState(page)).undoLabel).toBe(baseline);
  });

  test('a press outside the canvas commits the float before the UI acts', async ({ page }) => {
    await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    await page.keyboard.press('v');
    await page.keyboard.press('ArrowUp');
    await page.locator('[data-slot="options"]').click();
    await settled(page);
    expect((await layerState(page)).undoLabel).toBe('Move Selection');
    expect(pixel(await layerPixels(page), 4, 3)).toEqual(pixel(before, 4, 4));
  });

  test('Ctrl-drag with the Brush active moves the layer and keeps the Brush', async ({ page }) => {
    const id = await openFixture(page, { pixels: gradient() });
    const before = await layerPixels(page);
    await page.keyboard.press('b');
    await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'brush');
    await expect(surface(page)).not.toHaveCSS('cursor', 'move');
    await page.keyboard.down('Control');
    await expect(surface(page)).toHaveCSS('cursor', 'move');
    await mouseDrag(page, id, [
      { x: 5.5, y: 5.5 },
      { x: 12.5, y: 8.5 },
    ]);
    await page.keyboard.up('Control');
    await settled(page);
    const state = await layerState(page);
    expect(state.offset).toEqual([7, 3]);
    expect(state.undoLabel).toBe('Move');
    expect(await layerPixels(page)).toEqual(before);
    await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'brush');
    await expect(surface(page)).not.toHaveCSS('cursor', 'move');
  });

  test('a Ctrl-drag float commits as one step when Ctrl is released', async ({ page }) => {
    const id = await openFixture(page, { pixels: gradient() });
    await selectRect(page, 4, 4, 10, 8);
    const before = await layerPixels(page);
    const baseline = (await layerState(page)).undoLabel;
    await page.keyboard.press('b');
    await page.keyboard.down('Control');
    await mouseDrag(page, id, [
      { x: 5.5, y: 5.5 },
      { x: 5.5, y: 7.5 },
    ]);
    await settled(page);
    expect((await layerState(page)).undoLabel).toBe(baseline);
    await page.keyboard.up('Control');
    await settled(page);
    expect((await layerState(page)).undoLabel).toBe('Move Selection');
    expect(pixel(await layerPixels(page), 4, 9)).toEqual(pixel(before, 4, 7));
    await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'brush');
    await undo(page);
    expect(await layerPixels(page)).toEqual(before);
  });

  test('a locked layer refuses to move', async ({ page }) => {
    const id = await openFixture(page, { pixels: gradient() });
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
    await page.keyboard.press('v');
    await mouseDrag(page, id, [
      { x: 5.5, y: 5.5 },
      { x: 15.5, y: 5.5 },
    ]);
    const state = await layerState(page);
    expect(state.offset).toEqual([0, 0]);
    expect(state.canUndo).toBe(false);
  });
});
