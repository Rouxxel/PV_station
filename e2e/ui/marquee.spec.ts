import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type RasterizeModule = typeof import('../../src/core/selection/rasterize.ts');
type SelectionCoreModule = typeof import('../../src/core/selection/selection.ts');
type SelectionActionsModule = typeof import('../../src/state/actions/selection.ts');
type RendererModule = typeof import('../../src/render/renderer.ts');
type ReferenceModule = typeof import('../../src/core/compositing/reference.ts');
type Document = import('../../src/core/document/types.ts').Document;
type Rect = import('../../src/core/document/types.ts').Rect;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 40;
const H = 30;
/** Device (= CSS, DPR 1) px per document px in the test view. */
const ZOOM = 10;
const PAN = 40;
const FILL = [200, 40, 10, 255];

interface Point {
  x: number;
  y: number;
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const optionsBar = (page: Page) => page.locator('[data-slot="options"]');
const saveCell = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');
const tabs = (page: Page) => page.getByRole('tab');

/** Opens a W×H document with one opaque layer at 1000 %, pan 40 px. */
async function openFixture(page: Page): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h, rgba }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const doc: Document = {
        id: 'marquee-fixture',
        name: 'Marquee',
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
        name: 'Marquee',
        filePath: 'C:/marquee.pvs',
        buffers: new Map([['buf-layer', pixels]]),
      });
    },
    { w: W, h: H, rgba: FILL },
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
async function clientPoint(page: Page, id: string, p: Point): Promise<Point> {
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
    { docId: id, px: p.x, py: p.y },
  );
}

/** A mouse drag between document points, with modifier keys held from before the press. */
async function drag(page: Page, id: string, from: Point, to: Point, modifiers: string[] = []) {
  const a = await clientPoint(page, id, from);
  const b = await clientPoint(page, id, to);
  await page.mouse.move(a.x, a.y);
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 6 });
  await page.mouse.up();
  for (const key of modifiers) await page.keyboard.up(key);
  // Alt arms the menubar on release: disarm it.
  if (modifiers.includes('Alt')) await page.keyboard.press('Escape');
}

/** The active document's selection alpha (null = no selection). */
async function selectionAlpha(page: Page): Promise<number[] | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const selection = state.documents[state.activeDocumentId!]!.doc.selection;
    return selection ? [...selection.alpha] : null;
  });
}

async function undoLabel(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabel;
  });
}

async function rasterized(page: Page, shape: 'rect' | 'ellipse', rect: Rect, antiAlias: boolean) {
  return page.evaluate(
    async ({ w, h, kind, r, aa }) => {
      const raster = (await import(
        '/src/core/selection/rasterize.ts' as string
      )) as RasterizeModule;
      const fn = kind === 'rect' ? raster.rasterizeRect : raster.rasterizeEllipse;
      return [...fn(w, h, r, { antiAlias: aa })];
    },
    { w: W, h: H, kind: shape, r: rect, aa: antiAlias },
  );
}

/** `combine(a, b, mode)` of two rasterized non-AA rectangles. */
async function combined(page: Page, a: Rect, b: Rect, mode: 'add' | 'subtract' | 'intersect') {
  return page.evaluate(
    async ({ w, h, ra, rb, m }) => {
      const raster = (await import(
        '/src/core/selection/rasterize.ts' as string
      )) as RasterizeModule;
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const sel = (r: Rect) =>
        core.selectionFromAlpha(w, h, raster.rasterizeRect(w, h, r, { antiAlias: false }));
      return [...core.combine(sel(ra), sel(rb), m).alpha];
    },
    { w: W, h: H, ra: a, rb: b, m: mode },
  );
}

async function setOption(page: Page, tool: string, key: string, value: string | number | boolean) {
  await page.evaluate(
    async ({ t, k, v }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.setToolOption(t, k, v);
    },
    { t: tool, k: key, v: value },
  );
}

async function clickMenuItem(page: Page, id: string) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Select', exact: true }).click();
  await page.locator(`[data-item-id="${id}"]`).click();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Marquee tools', () => {
  test('M selects the rectangular marquee and Shift+M cycles to the elliptical one', async ({
    page,
  }) => {
    await openFixture(page);
    await page.keyboard.press('m');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'marquee-rect');
    await page.keyboard.press('Shift+M');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'marquee-ellipse');
    await page.keyboard.press('Shift+M');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'marquee-rect');
  });

  test('a rectangular drag selects exactly the rasterized document rectangle, undoably', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    await drag(page, id, { x: 5, y: 4 }, { x: 20, y: 15 });
    const expected = await rasterized(page, 'rect', { x: 5, y: 4, width: 15, height: 11 }, false);
    expect(await selectionAlpha(page)).toEqual(expected);
    expect(await undoLabel(page)).toBe('Rectangular Marquee');
    // Selection changes are history steps, but selections are not saved: not dirty.
    const dirty = await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const state = store.getAppStore().getState();
      return state.documents[state.activeDocumentId!]!.dirty;
    });
    expect(dirty).toBe(false);
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toBeNull();
    await page.keyboard.press('Control+Shift+z');
    expect(await selectionAlpha(page)).toEqual(expected);
  });

  test('selecting, undoing and redoing on a clean document keeps it saved', async ({ page }) => {
    const id = await openFixture(page);
    await expect(saveCell(page)).toHaveText('SAVED');
    await expect(tabs(page).first()).toHaveAccessibleName('Marquee');
    await page.keyboard.press('m');
    await drag(page, id, { x: 5, y: 4 }, { x: 20, y: 15 });
    expect(await selectionAlpha(page)).not.toBeNull();
    await expect(saveCell(page)).toHaveText('SAVED');
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toBeNull();
    await expect(saveCell(page)).toHaveText('SAVED');
    await expect(tabs(page).first()).toHaveAccessibleName('Marquee');
    await page.keyboard.press('Control+Shift+z');
    expect(await selectionAlpha(page)).not.toBeNull();
    await expect(saveCell(page)).toHaveText('SAVED');
    await expect(tabs(page).first()).toHaveAccessibleName('Marquee');
    await expect(tabs(page).first()).not.toContainText('*');
  });

  test('an elliptical drag equals the rasterized ellipse with the same anti-alias flag', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    await page.keyboard.press('Shift+M');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'marquee-ellipse');
    const rect = { x: 3, y: 2, width: 27, height: 19 };
    await drag(page, id, { x: 3, y: 2 }, { x: 30, y: 21 });
    expect(await selectionAlpha(page)).toEqual(await rasterized(page, 'ellipse', rect, true));
    expect(await undoLabel(page)).toBe('Elliptical Marquee');

    await setOption(page, 'marquee-ellipse', 'antiAlias', false);
    await drag(page, id, { x: 3, y: 2 }, { x: 30, y: 21 });
    expect(await selectionAlpha(page)).toEqual(await rasterized(page, 'ellipse', rect, false));
  });

  test('Shift, Alt and Shift+Alt at drag start add, subtract and intersect', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    const a = { x: 4, y: 4, width: 16, height: 12 };
    const b = { x: 12, y: 8, width: 20, height: 6 };
    const dragB = (mods: string[]) =>
      drag(page, id, { x: b.x, y: b.y }, { x: b.x + b.width, y: b.y + b.height }, mods);
    const dragA = () => drag(page, id, { x: a.x, y: a.y }, { x: a.x + a.width, y: a.y + a.height });

    await dragA();
    await dragB(['Shift']);
    expect(await selectionAlpha(page)).toEqual(await combined(page, a, b, 'add'));
    await dragA();
    await dragB(['Alt']);
    expect(await selectionAlpha(page)).toEqual(await combined(page, a, b, 'subtract'));
    await dragA();
    await dragB(['Shift', 'Alt']);
    expect(await selectionAlpha(page)).toEqual(await combined(page, a, b, 'intersect'));
    // Each combine is its own step: undo returns to the plain rectangle.
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toEqual(await rasterized(page, 'rect', a, false));
  });

  test('a click without a drag deselects in New mode', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    await drag(page, id, { x: 5, y: 5 }, { x: 15, y: 15 });
    expect(await selectionAlpha(page)).not.toBeNull();
    const p = await clientPoint(page, id, { x: 25, y: 20 });
    await page.mouse.click(p.x, p.y);
    expect(await selectionAlpha(page)).toBeNull();
    expect(await undoLabel(page)).toBe('Deselect');
  });
});

test.describe('Select menu', () => {
  test('All, Deselect, Reselect and Inverse work from shortcuts and menu, each undoable', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    const full = new Array<number>(W * H).fill(255);
    const rect = { x: 2, y: 3, width: 10, height: 8 };
    const shape = await rasterized(page, 'rect', rect, false);
    const inverse = shape.map((v) => 255 - v);

    // Disabled states without a selection.
    await page.getByRole('menubar').getByRole('menuitem', { name: 'Select', exact: true }).click();
    await expect(page.locator('[data-item-id="select.all"]')).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    for (const item of ['deselect', 'reselect', 'inverse']) {
      await expect(page.locator(`[data-item-id="select.${item}"]`)).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    }
    await page.keyboard.press('Escape');

    await page.keyboard.press('Control+a');
    expect(await selectionAlpha(page)).toEqual(full);
    expect(await undoLabel(page)).toBe('Select All');
    await page.keyboard.press('Control+d');
    expect(await selectionAlpha(page)).toBeNull();
    await page.keyboard.press('Control+z');
    expect(await selectionAlpha(page)).toEqual(full);

    await drag(page, id, { x: 2, y: 3 }, { x: 12, y: 11 });
    expect(await selectionAlpha(page)).toEqual(shape);
    await clickMenuItem(page, 'select.deselect');
    expect(await selectionAlpha(page)).toBeNull();
    await page.keyboard.press('Control+Shift+d');
    expect(await selectionAlpha(page)).toEqual(shape);
    expect(await undoLabel(page)).toBe('Reselect');
    await page.keyboard.press('Control+Shift+i');
    expect(await selectionAlpha(page)).toEqual(inverse);
    expect(await undoLabel(page)).toBe('Inverse');
    await clickMenuItem(page, 'select.inverse');
    expect(await selectionAlpha(page)).toEqual(shape);
    await clickMenuItem(page, 'select.deselect');
    await clickMenuItem(page, 'select.reselect');
    expect(await selectionAlpha(page)).toEqual(shape);
    await clickMenuItem(page, 'select.all');
    expect(await selectionAlpha(page)).toEqual(full);

    // Walk the history back and forth.
    const states = [full, shape, null, shape, inverse, shape, null, shape, full];
    for (let i = states.length - 1; i > 0; i--) {
      await page.keyboard.press('Control+z');
      expect(await selectionAlpha(page)).toEqual(states[i - 1]);
    }
    for (let i = 1; i < states.length; i++) {
      await page.keyboard.press('Control+Shift+z');
      expect(await selectionAlpha(page)).toEqual(states[i]);
    }
  });
});

test.describe('Marching ants', () => {
  test('ants draw black and white on the boundary but never change the composite', async ({
    page,
  }) => {
    await openFixture(page);
    // Frames are drawn only by flush() from here on, so readbacks see a fresh frame.
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    const result = await page.evaluate(
      async ({ w, h, zoom, pan }) => {
        const actions = (await import(
          '/src/state/actions/selection.ts' as string
        )) as SelectionActionsModule;
        const raster = (await import(
          '/src/core/selection/rasterize.ts' as string
        )) as RasterizeModule;
        const core = (await import(
          '/src/core/selection/selection.ts' as string
        )) as SelectionCoreModule;
        const store = (await import('/src/state/store.ts' as string)) as StoreModule;
        const rendererModule = (await import(
          '/src/render/renderer.ts' as string
        )) as RendererModule;
        const reference = (await import(
          '/src/core/compositing/reference.ts' as string
        )) as ReferenceModule;
        const app = store.getAppStore();
        const docOf = () => {
          const state = app.getState();
          return state.documents[state.activeDocumentId!]!.doc;
        };
        const composites = (doc: Document) => {
          const renderer = new rendererModule.Renderer();
          renderer.attach(document.createElement('canvas'));
          renderer.setDocument(doc, app.getState().bufferStore);
          const gpu = [...renderer.readComposite()];
          renderer.dispose();
          const cpu = [
            ...reference.compositeDocument(doc, app.getState().bufferStore).toStraightRgba8(),
          ];
          return { gpu, cpu };
        };
        const probe = window.__pvCanvas!;
        const read = () => {
          const canvas = probe.canvas;
          const gl = canvas.getContext('webgl2')!;
          const out = new Uint8Array(canvas.width * canvas.height * 4);
          gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
          return { out, width: canvas.width, height: canvas.height };
        };
        const at = (img: ReturnType<typeof read>, x: number, y: number) => {
          const i = ((img.height - 1 - y) * img.width + x) * 4;
          return [...img.out.slice(i, i + 4)];
        };

        const before = composites(docOf());
        probe.flush();
        const rect = { x: 5, y: 4, width: 15, height: 11 };
        actions.setSelection(
          core.selectionFromAlpha(w, h, raster.rasterizeRect(w, h, rect, { antiAlias: false })),
          'Rectangular Marquee',
          app,
        );
        probe.flush();
        const img = read();
        // Left edge (document x = 5) sits on device column pan + 5 · zoom.
        const column = pan + rect.x * zoom;
        const edge: number[][] = [];
        for (let y = pan + rect.y * zoom; y < pan + (rect.y + rect.height) * zoom; y++) {
          edge.push(at(img, column, y));
        }
        const top: number[][] = [];
        const row = pan + rect.y * zoom;
        for (let x = pan + rect.x * zoom; x < pan + (rect.x + rect.width) * zoom; x++) {
          top.push(at(img, x, row));
        }
        const inside = at(img, pan + 10 * zoom + 5, pan + 9 * zoom + 5);
        const after = composites(docOf());
        return { edge, top, inside, before, after };
      },
      { w: W, h: H, zoom: ZOOM, pan: PAN },
    );
    const isBlack = (p: number[]) => p[0] === 0 && p[1] === 0 && p[2] === 0 && p[3] === 255;
    const isWhite = (p: number[]) => p[0] === 255 && p[1] === 255 && p[2] === 255 && p[3] === 255;
    for (const line of [result.edge, result.top]) {
      expect(line.some(isBlack)).toBe(true);
      expect(line.some(isWhite)).toBe(true);
      expect(line.every((p) => isBlack(p) || isWhite(p))).toBe(true);
    }
    expect(result.inside).toEqual(FILL);
    expect(result.after.gpu).toEqual(result.before.gpu);
    expect(result.after.cpu).toEqual(result.before.cpu);
  });

  test('the dash pattern steps over time and a marquee drag previews its outline', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('m');
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    const readEdge = () =>
      page.evaluate(
        ({ zoom, pan }) => {
          const probe = window.__pvCanvas!;
          probe.flush();
          const canvas = probe.canvas;
          const gl = canvas.getContext('webgl2')!;
          const out: number[] = [];
          const px = new Uint8Array(4);
          for (let x = pan + 5 * zoom; x < pan + 20 * zoom; x++) {
            gl.readPixels(
              x,
              canvas.height - 1 - (pan + 4 * zoom),
              1,
              1,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              px,
            );
            out.push(px[0]!);
          }
          return out;
        },
        { zoom: ZOOM, pan: PAN },
      );

    // Preview: the outline is visible before the drag ends; the store is untouched.
    const a = await clientPoint(page, id, { x: 5, y: 4 });
    const b = await clientPoint(page, id, { x: 20, y: 15 });
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 4 });
    expect(await selectionAlpha(page)).toBeNull();
    const preview = await readEdge();
    expect(preview.includes(0) && preview.includes(255)).toBe(true);
    await page.mouse.up();

    const first = await readEdge();
    await page.waitForTimeout(450);
    const later = await readEdge();
    expect(later).not.toEqual(first);
  });
});
