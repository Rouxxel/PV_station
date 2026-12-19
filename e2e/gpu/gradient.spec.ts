import { expect, test, type Page } from '@playwright/test';

// Gradient tool: the GPU fill pass's linear and radial gradient sources match the CPU reference
// (src/core/fill/gradient.ts) within ±2/255 at both ends, the midpoint and over the whole layer,
// for FG→BG and FG→Transparent through a feathered selection on an offset layer; the tool's
// drag applies one undoable `Gradient` step, Shift constrains it to 45°, mask targets get grey
// and in Quick Mask it paints the Quick Mask buffer (grey ramp) instead of the layer.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  store: typeof import('../../src/state/store.ts');
  fill: typeof import('../../src/state/actions/fill.ts');
  history: typeof import('../../src/state/actions/history.ts');
  selection: typeof import('../../src/state/actions/selection.ts');
  selectionCore: typeof import('../../src/core/selection/selection.ts');
  masks: typeof import('../../src/state/actions/masks.ts');
  paint: typeof import('../../src/state/actions/paint.ts');
  gradient: typeof import('../../src/core/fill/gradient.ts');
  menu: typeof import('../../src/app/menu/items/edit-fill.ts');
  viewportState: typeof import('../../src/app/canvas/viewportState.ts');
  viewport: typeof import('../../src/core/geometry/viewport.ts');
  selectionPass: typeof import('../../src/render/passes/selection.pass.ts');
};

const W = 40;
const H = 30;
/** The paint layer: 30×34 at (4, −2), partly outside the document. */
const LW = 30;
const LH = 34;
const OX = 4;
const OY = -2;
const TOLERANCE = 2;
const ZOOM = 10;
const PAN = 40;

test.use({ viewport: { width: 1280, height: 800 } });

interface Point {
  x: number;
  y: number;
}

/** Opens the fixture: an opaque base and an offset paint layer with partial alpha and a mask. */
async function openDocument(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ w, h, lw, lh, ox, oy }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as Modules['documents'];
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
      const paint = new Uint8ClampedArray(lw * lh * 4);
      for (let y = 0; y < lh; y++) {
        for (let x = 0; x < lw; x++) {
          const a = ((x + y) % 5) * 60;
          paint.set(a === 0 ? [0, 0, 0, 0] : [x * 8, y * 7, 200 - x * 3, a], (y * lw + x) * 4);
        }
      }
      const base = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) base.set([30, 30, 30, 255], i * 4);
      const layer = (
        id: string,
        width: number,
        height: number,
        extra: Record<string, unknown>,
      ) => ({
        id,
        kind: 'pixel' as const,
        name: id,
        visible: true,
        locked: false,
        opacity: 1,
        mask: null,
        clipped: false,
        blendMode: 'normal' as const,
        buffer: `buf-${id}`,
        width,
        height,
        offsetX: 0,
        offsetY: 0,
        ...extra,
      });
      documents.openLoadedDocument({
        doc: {
          id: 'gradient-doc',
          name: 'Gradient',
          width: w,
          height: h,
          ppi: 72,
          layers: [
            layer('base', w, h, {}),
            layer('paint', lw, lh, {
              offsetX: ox,
              offsetY: oy,
              mask: { buffer: 'mask-paint', enabled: true },
            }),
          ],
          activeLayerId: 'paint',
          selectedLayerIds: ['paint'],
          selection: null,
          guides: [],
          guidesLocked: false,
          colorSpace: 'srgb-8',
        },
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          ['buf-base', base],
          ['buf-paint', paint],
          ['mask-paint', new Uint8Array(w * h).fill(180)],
        ]),
        name: 'Gradient',
        filePath: 'C:/gradient.pvs',
      });
      store.getAppStore().setState({ colors: { fg: '#e62878', bg: '#20c040' } });
    },
    { w: W, h: H, lw: LW, lh: LH, ox: OX, oy: OY },
  );
  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(2);
}

/** A rectangle selection feathered by 3 px (soft edges, partial coverage). */
async function selectFeathered(page: Page): Promise<void> {
  await page.evaluate(
    async ({ w, h }) => {
      const selection = (await import(
        '/src/state/actions/selection.ts' as string
      )) as Modules['selection'];
      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as Modules['selectionCore'];
      const alpha = new Uint8Array(w * h);
      for (let y = 5; y < 25; y++) for (let x = 3; x < 36; x++) alpha[y * w + x] = 255;
      selection.setSelection(core.feather(core.selectionFromAlpha(w, h, alpha), 3), 'Feather');
    },
    { w: W, h: H },
  );
}

async function buffer(page: Page, id: string): Promise<number[]> {
  return page.evaluate(async (bufferId) => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    return Array.from(store.getAppStore().getState().bufferStore.get(bufferId)!);
  }, id);
}

async function undoLabels(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const history = (await import('/src/state/actions/history.ts' as string)) as Modules['history'];
    await history.historySettled();
    const state = store.getAppStore().getState();
    return state.documents[state.activeDocumentId!]!.history.undoLabels();
  });
}

async function step(page: Page, kind: 'undo' | 'redo'): Promise<void> {
  await page.evaluate(async (which) => {
    const history = (await import('/src/state/actions/history.ts' as string)) as Modules['history'];
    await history.historySettled();
    if (which === 'undo') history.undo();
    else history.redo();
    await history.historySettled();
  }, kind);
}

/** Channel mismatches above `tolerance` (first 20); colour under alpha 0 is not compared. */
function mismatches(actual: number[], expected: number[], channels: 1 | 4): string[] {
  if (actual.length !== expected.length) return [`length ${actual.length} vs ${expected.length}`];
  const bad: string[] = [];
  for (let i = 0; i < actual.length && bad.length < 20; i++) {
    if (channels === 4 && i % 4 !== 3) {
      const a = i - (i % 4) + 3;
      if (actual[a] === 0 || expected[a] === 0) continue;
    }
    if (Math.abs(actual[i]! - expected[i]!) > TOLERANCE) {
      bad.push(`#${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
  return bad;
}

const CASES = [
  { shape: 'linear', colors: 'fg-bg' },
  { shape: 'linear', colors: 'fg-transparent' },
  { shape: 'radial', colors: 'fg-bg' },
  { shape: 'radial', colors: 'fg-transparent' },
] as const;

for (const { shape, colors } of CASES) {
  test(`${shape} ${colors} on the GPU matches the CPU reference through a feathered selection`, async ({
    page,
  }) => {
    await openDocument(page);
    await selectFeathered(page);
    const before = await buffer(page, 'buf-paint');
    // Document points; in layer pixels they are offset by (−4, +2).
    const start = { x: 6.5, y: 8.25 };
    const end = { x: 30.5, y: 20.75 };
    const result = await page.evaluate(
      async ({ shape, colors, start, end, lw, lh, ox, oy }) => {
        const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
        const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];
        const paint = (await import('/src/state/actions/paint.ts' as string)) as Modules['paint'];
        const gradient = (await import(
          '/src/core/fill/gradient.ts' as string
        )) as Modules['gradient'];
        const menu = (await import(
          '/src/app/menu/items/edit-fill.ts' as string
        )) as Modules['menu'];
        const state = store.getAppStore().getState();
        const doc = state.documents[state.activeDocumentId!]!.doc;
        const clip = paint.selectionClip(doc.selection!, {
          width: lw,
          height: lh,
          offsetX: ox,
          offsetY: oy,
        });
        const block = {
          pixels: state.bufferStore.get('buf-paint')!,
          width: lw,
          height: lh,
          channels: 4 as const,
        };
        const [from, to] = gradient.gradientStops([230, 40, 120], [32, 192, 64], colors, false);
        const params = {
          gradient: {
            shape,
            start: { x: start.x - ox, y: start.y - oy },
            end: { x: end.x - ox, y: end.y - oy },
            from,
            to,
          },
          opacity: 0.8,
          blendMode: 'normal' as const,
        };
        const expected = Array.from(gradient.gradientBlockReference(block, clip, params));
        // The registered engine must be the GPU one and must run (no silent CPU fallback).
        const gpu = menu.gpuFillEngine(block, clip, params);
        // A sub-block placed with its origin gives the same pixels as the full block.
        const sub = { x: 7, y: 9, width: 12, height: 10 };
        const pick = (data: ArrayLike<number>, width: number, ch: number) => {
          const out: number[] = [];
          for (let y = sub.y; y < sub.y + sub.height; y++) {
            for (let x = sub.x; x < sub.x + sub.width; x++) {
              for (let c = 0; c < ch; c++) out.push(data[(y * width + x) * ch + c]!);
            }
          }
          return out;
        };
        const subGpu = menu.gpuFillEngine(
          {
            pixels: Uint8ClampedArray.from(pick(block.pixels, lw, 4)),
            width: sub.width,
            height: sub.height,
            channels: 4,
          },
          Uint8Array.from(pick(clip, lw, 1)),
          { ...params, origin: { x: sub.x, y: sub.y } },
        );
        const ok = await fill.applyGradient({
          shape,
          colors,
          reverse: false,
          start,
          end,
          opacity: 0.8,
          blendMode: 'normal',
        });
        return {
          ok,
          gpu: gpu ? Array.from(gpu) : null,
          subGpu: subGpu ? Array.from(subGpu) : null,
          subExpected: pick(expected, lw, 4),
          expected,
          after: Array.from(store.getAppStore().getState().bufferStore.get('buf-paint')!),
          clip: Array.from(clip),
        };
      },
      { shape, colors, start, end, lw: LW, lh: LH, ox: OX, oy: OY },
    );
    expect(result.ok).toBe(true);
    expect(result.gpu).not.toBeNull();
    expect(mismatches(result.gpu!, result.expected, 4)).toEqual([]);
    expect(mismatches(result.subGpu!, result.subExpected, 4)).toEqual([]);
    expect(mismatches(result.after, result.expected, 4)).toEqual([]);

    // Both ends and the midpoint, explicitly (layer pixels containing those document points).
    for (const t of [0, 0.5, 1]) {
      const x = Math.floor(start.x + (end.x - start.x) * t) - OX;
      const y = Math.floor(start.y + (end.y - start.y) * t) - OY;
      const i = (y * LW + x) * 4;
      expect(result.clip[y * LW + x]).toBeGreaterThan(0);
      expect(mismatches(result.after.slice(i, i + 4), result.expected.slice(i, i + 4), 4)).toEqual(
        [],
      );
    }

    // Unselected pixels (including the part outside the document) keep their exact bytes.
    const changedOutside = result.clip.flatMap((c, i) =>
      c === 0 && [0, 1, 2, 3].some((k) => result.after[i * 4 + k] !== before[i * 4 + k]) ? [i] : [],
    );
    expect(changedOutside).toEqual([]);
    expect(result.after).not.toEqual(before);
    expect(await undoLabels(page)).toEqual(['Feather', 'Gradient']);
    await step(page, 'undo');
    expect(await buffer(page, 'buf-paint')).toEqual(before);
    await step(page, 'redo');
    expect(await buffer(page, 'buf-paint')).toEqual(result.after);
  });
}

test('the Gradient on a mask target writes grey (luminance) matching the reference', async ({
  page,
}) => {
  await openDocument(page);
  await selectFeathered(page);
  const paintBefore = await buffer(page, 'buf-paint');
  const maskBefore = await buffer(page, 'mask-paint');
  const result = await page.evaluate(
    async ({ w, h }) => {
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
      const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];
      const masks = (await import('/src/state/actions/masks.ts' as string)) as Modules['masks'];
      const gradient = (await import(
        '/src/core/fill/gradient.ts' as string
      )) as Modules['gradient'];
      const menu = (await import('/src/app/menu/items/edit-fill.ts' as string)) as Modules['menu'];
      masks.setPaintTarget('mask');
      const state = store.getAppStore().getState();
      const doc = state.documents[state.activeDocumentId!]!.doc;
      const block = {
        pixels: state.bufferStore.get('mask-paint')!,
        width: w,
        height: h,
        channels: 1 as const,
      };
      const [from, to] = gradient.gradientStops([230, 40, 120], [32, 192, 64], 'fg-bg', true);
      const params = {
        gradient: {
          shape: 'linear' as const,
          start: { x: 2, y: 15 },
          end: { x: 38, y: 15 },
          from,
          to,
        },
        opacity: 1,
        blendMode: 'normal' as const,
      };
      const expected = Array.from(
        gradient.gradientBlockReference(block, doc.selection!.alpha, params),
      );
      const gpu = menu.gpuFillEngine(block, doc.selection!.alpha, params);
      const ok = await fill.applyGradient({
        shape: 'linear',
        colors: 'fg-bg',
        reverse: true,
        start: { x: 2, y: 15 },
        end: { x: 38, y: 15 },
        opacity: 1,
        blendMode: 'normal',
      });
      return {
        ok,
        expected,
        gpu: gpu ? Array.from(gpu) : null,
        after: Array.from(store.getAppStore().getState().bufferStore.get('mask-paint')!),
        selection: Array.from(doc.selection!.alpha),
      };
    },
    { w: W, h: H },
  );
  expect(result.ok).toBe(true);
  expect(result.gpu).not.toBeNull();
  expect(mismatches(result.gpu!, result.expected, 1)).toEqual([]);
  expect(mismatches(result.after, result.expected, 1)).toEqual([]);
  // Reverse: BG (luminance ≈ 129.6) at the start, FG (≈ 106.0) at the end. Document (20, 15) is
  // fully selected at t = 18.5 / 36, so the mask holds that grey.
  const grey = 129.6 + (106.0 - 129.6) * (18.5 / 36);
  expect(Math.abs(result.after[15 * W + 20]! - grey)).toBeLessThanOrEqual(TOLERANCE);
  expect(result.after.filter((v, i) => result.selection[i] === 0 && v !== maskBefore[i])).toEqual(
    [],
  );
  expect(await buffer(page, 'buf-paint')).toEqual(paintBefore);
  await step(page, 'undo');
  expect(await buffer(page, 'mask-paint')).toEqual(maskBefore);
  await step(page, 'redo');
  expect(await buffer(page, 'mask-paint')).toEqual(result.after);
});

/** Sets the view to 1000 % with a 40 px pan so document points map to exact client points. */
async function setView(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const vs = (await import(
          '/src/app/canvas/viewportState.ts' as string
        )) as Modules['viewportState'];
        return vs.getViewport('gradient-doc') !== undefined;
      }),
    )
    .toBe(true);
  await page.evaluate(
    async ({ zoom, pan }) => {
      const vs = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as Modules['viewportState'];
      const v = vs.getViewport('gradient-doc')!;
      vs.setViewport('gradient-doc', { ...v, zoom, panX: pan, panY: pan });
    },
    { zoom: ZOOM, pan: PAN },
  );
  await expect(page.locator('[data-slot="canvas-surface"]')).toBeVisible();
}

async function clientPoint(page: Page, p: Point): Promise<Point> {
  return page.evaluate(
    async ({ px, py }) => {
      const vs = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as Modules['viewportState'];
      const geometry = (await import(
        '/src/core/geometry/viewport.ts' as string
      )) as Modules['viewport'];
      const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
      const s = geometry.docToScreen(vs.getViewport('gradient-doc')!, { x: px, y: py });
      return { x: rect.left + s.x, y: rect.top + s.y };
    },
    { px: p.x, py: p.y },
  );
}

async function previewPoints(page: Page): Promise<Point[] | null> {
  return page.evaluate(async () => {
    const pass = (await import(
      '/src/render/passes/selection.pass.ts' as string
    )) as Modules['selectionPass'];
    const preview = pass.getSelectionPreview();
    return preview && preview.shape === 'path' ? preview.points.map((p) => ({ ...p })) : null;
  });
}

/** Drags with the Gradient tool between document points; returns the mid-drag preview. */
async function dragGradient(page: Page, from: Point, to: Point, shift: boolean) {
  const a = await clientPoint(page, from);
  const b = await clientPoint(page, to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.move(b.x, b.y, { steps: 6 });
  const preview = await previewPoints(page);
  await page.mouse.up();
  if (shift) await page.keyboard.up('Shift');
  return preview;
}

/** True when every row of the layer's covered area is identical (a horizontal gradient). */
function rowsIdentical(pixels: number[], rows: [number, number], cols: [number, number]): boolean {
  for (let y = rows[0] + 1; y < rows[1]; y++) {
    for (let x = cols[0]; x < cols[1]; x++) {
      for (let c = 0; c < 4; c++) {
        if (pixels[(y * LW + x) * 4 + c] !== pixels[(rows[0] * LW + x) * 4 + c]) return false;
      }
    }
  }
  return true;
}

test('G selects the Gradient, Shift+G cycles; a drag applies one Gradient step and Shift constrains to 45°', async ({
  page,
}) => {
  await openDocument(page);
  // Make the layer opaque so rows compare cleanly.
  await page.evaluate(
    async ({ lw, lh }) => {
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
      const app = store.getAppStore();
      const pixels = new Uint8ClampedArray(lw * lh * 4).fill(255);
      const bufferStore = new Map(app.getState().bufferStore);
      bufferStore.set('buf-paint', pixels);
      app.setState({ bufferStore });
    },
    { lw: LW, lh: LH },
  );
  await setView(page);
  await page.keyboard.press('g');
  await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'gradient');
  // Gradient and Paint Bucket share the G slot: Shift+G cycles between them.
  await page.keyboard.press('Shift+G');
  await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'paint-bucket');
  await page.keyboard.press('Shift+G');
  await expect(page.locator('[data-slot="options"]')).toHaveAttribute('data-tool', 'gradient');
  const before = await buffer(page, 'buf-paint');

  // Without Shift a slanted drag gives a slanted gradient (rows differ).
  const free = await dragGradient(page, { x: 6, y: 6 }, { x: 30, y: 14 }, false);
  expect(free).toHaveLength(2);
  expect(free![1]!.y).not.toBeCloseTo(free![0]!.y, 3);
  expect(await previewPoints(page)).toBeNull();
  expect(await undoLabels(page)).toEqual(['Gradient']);
  const slanted = await buffer(page, 'buf-paint');
  // Layer rows 4..30 = document rows 2..28, columns 0..30 = document 4..34.
  expect(rowsIdentical(slanted, [4, 30], [0, LW])).toBe(false);
  await step(page, 'undo');
  expect(await buffer(page, 'buf-paint')).toEqual(before);

  // With Shift the same drag snaps to horizontal: the preview line is level and rows match.
  const constrained = await dragGradient(page, { x: 6, y: 6 }, { x: 30, y: 14 }, true);
  expect(constrained).toHaveLength(2);
  expect(constrained![1]!.y).toBeCloseTo(constrained![0]!.y, 6);
  expect(await undoLabels(page)).toEqual(['Gradient']);
  const level = await buffer(page, 'buf-paint');
  expect(rowsIdentical(level, [4, 30], [0, LW])).toBe(true);
  expect(level).not.toEqual(before);

  // Shift near the diagonal snaps to 45°: |dx| = |dy| on the preview line.
  await step(page, 'undo');
  const diagonal = await dragGradient(page, { x: 6, y: 6 }, { x: 20, y: 18 }, true);
  const dx = diagonal![1]!.x - diagonal![0]!.x;
  const dy = diagonal![1]!.y - diagonal![0]!.y;
  expect(Math.abs(dx)).toBeCloseTo(Math.abs(dy), 6);
  await step(page, 'undo');
  expect(await buffer(page, 'buf-paint')).toEqual(before);
  await step(page, 'redo');
  expect(await undoLabels(page)).toEqual(['Gradient']);
});

test('the Gradient paints the Quick Mask, not the layer, and refuses a locked layer', async ({
  page,
}) => {
  await openDocument(page);
  const result = await page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];
    const selection = (await import(
      '/src/state/actions/selection.ts' as string
    )) as Modules['selection'];
    const app = store.getAppStore();
    const before = app.getState().bufferStore.get('buf-paint');
    const options = {
      shape: 'linear' as const,
      colors: 'fg-bg' as const,
      reverse: false,
      start: { x: 0, y: 0 },
      end: { x: 20, y: 0 },
      opacity: 1,
      blendMode: 'normal' as const,
    };
    selection.enterQuickMask();
    const inQuickMask = await fill.applyGradient(options);
    const mask = selection.quickMaskAlpha()!;
    const ramp = mask[0]! < mask[10]! && mask[10]! < mask[19]!;
    const layerKept = app.getState().bufferStore.get('buf-paint') === before;
    selection.exitQuickMask();
    const state = app.getState();
    const id = state.activeDocumentId!;
    const entry = state.documents[id]!;
    app.setState({
      documents: {
        ...state.documents,
        [id]: {
          ...entry,
          doc: {
            ...entry.doc,
            layers: entry.doc.layers.map((l) => (l.id === 'paint' ? { ...l, locked: true } : l)),
          },
        },
      },
    });
    const locked = await fill.applyGradient(options);
    return {
      inQuickMask,
      ramp,
      layerKept,
      locked,
      same: app.getState().bufferStore.get('buf-paint') === before,
    };
  });
  expect(result).toEqual({
    inQuickMask: true,
    ramp: true,
    layerKept: true,
    locked: false,
    same: true,
  });
});
