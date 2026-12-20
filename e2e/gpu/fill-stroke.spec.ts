import { expect, test, type Page } from '@playwright/test';

// Edit > Fill and Edit > Stroke: the GPU fill pass matches the CPU compositing of the fill colour

// through the selection alpha (±2/255) for Normal and Multiply at 50 % on a layer with partial

// alpha; a fill without a selection covers the whole layer; mask targets get grey; stroke bands

// (Inside / Centre / Outside) change pixels exactly where the morphology coverage is > 0; both

// commands undo and redo.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');

  store: typeof import('../../src/state/store.ts');

  fill: typeof import('../../src/state/actions/fill.ts');

  history: typeof import('../../src/state/actions/history.ts');

  selection: typeof import('../../src/state/actions/selection.ts');

  selectionCore: typeof import('../../src/core/selection/selection.ts');

  masks: typeof import('../../src/state/actions/masks.ts');

  paint: typeof import('../../src/state/actions/paint.ts');

  reference: typeof import('../../src/core/fill/fillReference.ts');

  menu: typeof import('../../src/app/menu/items/edit-fill.ts');
};

const SIZE = 32;

const TOLERANCE = 2;

test.use({ viewport: { width: 1280, height: 800 } });

/** Opens a 32×32 document: an opaque black base and an offset layer with partial alpha + mask. */

async function openDocument(page: Page): Promise<void> {
  await page.goto('/');

  await page.evaluate(() => localStorage.clear());

  await page.reload();

  await expect(page.getByRole('menubar')).toBeVisible();

  await page.evaluate(async (size) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as Modules['documents'];

    // The paint layer is 28×36 at (4, −2): part of it lies outside the document.

    const lw = 28;

    const lh = 36;

    const paint = new Uint8ClampedArray(lw * lh * 4);

    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        const a = ((x + y) % 6) * 50;

        paint.set(a === 0 ? [0, 0, 0, 0] : [x * 9, y * 7, 200 - x * 3, a], (y * lw + x) * 4);
      }
    }

    const base = new Uint8ClampedArray(size * size * 4);

    for (let i = 0; i < size * size; i++) base.set([0, 0, 0, 255], i * 4);

    const mask = new Uint8Array(size * size).fill(200);

    const layer = (id: string, width: number, height: number, extra: Record<string, unknown>) => ({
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
        id: 'fill-doc',

        name: 'Fill',

        width: size,

        height: size,

        ppi: 72,

        layers: [
          layer('base', size, size, {}),

          layer('paint', lw, lh, {
            offsetX: 4,

            offsetY: -2,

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

        ['mask-paint', mask],
      ]),

      name: 'Fill',

      filePath: 'C:/fill.pvs',
    });
  }, SIZE);

  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(2);
}

/** Sets a selection whose alpha is a horizontal ramp inside a rectangle (partial coverage). */

async function selectRamp(page: Page): Promise<void> {
  await page.evaluate(async (size) => {
    const selection = (await import(
      '/src/state/actions/selection.ts' as string
    )) as Modules['selection'];

    const core = (await import(
      '/src/core/selection/selection.ts' as string
    )) as Modules['selectionCore'];

    const alpha = new Uint8Array(size * size);

    for (let y = 3; y < 27; y++) for (let x = 2; x < 30; x++) alpha[y * size + x] = 40 + x * 7;

    selection.setSelection(core.selectionFromAlpha(size, size, alpha), 'Set Selection');
  }, SIZE);
}

async function selectRect(page: Page, x0: number, y0: number, x1: number, y1: number) {
  await page.evaluate(
    async ({ size, x0, y0, x1, y1 }) => {
      const selection = (await import(
        '/src/state/actions/selection.ts' as string
      )) as Modules['selection'];

      const core = (await import(
        '/src/core/selection/selection.ts' as string
      )) as Modules['selectionCore'];

      const alpha = new Uint8Array(size * size);

      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) alpha[y * size + x] = 255;

      selection.setSelection(core.selectionFromAlpha(size, size, alpha), 'Rectangular Marquee');
    },

    { size: SIZE, x0, y0, x1, y1 },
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

/** Channel mismatches above `tolerance` (first 20). */

function mismatches(actual: number[], expected: number[], tolerance: number): string[] {
  if (actual.length !== expected.length) return [`length ${actual.length} vs ${expected.length}`];

  const bad: string[] = [];

  for (let i = 0; i < actual.length && bad.length < 20; i++) {
    // Colour under alpha 0 is not compared (readback rule).

    if (i % 4 !== 3 && (actual[i - (i % 4) + 3] === 0 || expected[i - (i % 4) + 3] === 0)) continue;

    if (Math.abs(actual[i]! - expected[i]!) > tolerance) {
      bad.push(`#${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }

  return bad;
}

for (const blendMode of ['normal', 'multiply'] as const) {
  test(`fill at 50 % ${blendMode} through the selection alpha matches the CPU reference`, async ({
    page,
  }) => {
    await openDocument(page);

    await selectRamp(page);

    const before = await buffer(page, 'buf-paint');

    const result = await page.evaluate(async (mode) => {
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

      const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];

      const paint = (await import('/src/state/actions/paint.ts' as string)) as Modules['paint'];

      const ref = (await import(
        '/src/core/fill/fillReference.ts' as string
      )) as Modules['reference'];

      const menu = (await import('/src/app/menu/items/edit-fill.ts' as string)) as Modules['menu'];

      const state = store.getAppStore().getState();

      const doc = state.documents[state.activeDocumentId!]!.doc;

      const target = { width: 28, height: 36, offsetX: 4, offsetY: -2 };

      const clip = paint.selectionClip(doc.selection!, target);

      const pixels = state.bufferStore.get('buf-paint')!;

      const params = { color: [230, 40, 120] as const, opacity: 0.5, blendMode: mode };

      const block = { pixels, width: 28, height: 36, channels: 4 as const };

      const expected = Array.from(ref.fillBlockReference(block, clip, params));

      // The registered engine must be the GPU one and must run (no silent CPU fallback).

      const gpu = menu.gpuFillEngine(block, clip, params);

      const ok = await fill.fillSelection({
        contents: 'color',

        color: '#e62878',

        opacity: 0.5,

        blendMode: mode,
      });

      return {
        ok,

        gpu: gpu ? Array.from(gpu) : null,

        expected,

        after: Array.from(store.getAppStore().getState().bufferStore.get('buf-paint')!),

        clip: Array.from(clip),
      };
    }, blendMode);

    expect(result.ok).toBe(true);

    expect(result.gpu).not.toBeNull();

    expect(mismatches(result.gpu!, result.expected, TOLERANCE)).toEqual([]);

    expect(mismatches(result.after, result.expected, TOLERANCE)).toEqual([]);

    // Unselected pixels (including the part outside the document) keep their exact bytes.

    const changedOutside: number[] = [];

    result.clip.forEach((c, i) => {
      if (c !== 0) return;

      for (let k = 0; k < 4; k++) {
        if (result.after[i * 4 + k] !== before[i * 4 + k]) changedOutside.push(i);
      }
    });

    expect(changedOutside).toEqual([]);

    expect(result.after).not.toEqual(before);

    expect(await undoLabels(page)).toEqual(['Set Selection', 'Fill']);

    await step(page, 'undo');

    expect(await buffer(page, 'buf-paint')).toEqual(before);

    await step(page, 'redo');

    expect(await buffer(page, 'buf-paint')).toEqual(result.after);
  });
}

test('Edit > Fill without a selection fills the whole layer (Shift+F5 dialog)', async ({
  page,
}) => {
  await openDocument(page);

  const before = await buffer(page, 'buf-paint');

  await page.keyboard.press('Shift+F5');

  const dialog = page.locator('[data-dialog-id="fill"]');

  await expect(dialog).toBeVisible();

  await dialog.getByTestId('fill-contents').click();

  await page.getByRole('option', { name: 'White' }).click();

  await expect(dialog.getByTestId('fill-contents')).toHaveAttribute('data-value', 'white');

  await dialog.locator('[data-dialog-primary]').click();

  await expect(dialog).toBeHidden();

  expect(await undoLabels(page)).toEqual(['Fill']);

  const after = await buffer(page, 'buf-paint');

  const notWhite = after.filter((v) => v !== 255).length;

  expect(notWhite).toBe(0);

  await step(page, 'undo');

  expect(await buffer(page, 'buf-paint')).toEqual(before);

  await step(page, 'redo');

  expect(await buffer(page, 'buf-paint')).toEqual(after);
});

test('fill refuses a locked layer and fills masks with grey', async ({ page }) => {
  await openDocument(page);

  const refused = await page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

    const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];

    const app = store.getAppStore();

    const state = app.getState();

    const id = state.activeDocumentId!;

    const entry = state.documents[id]!;

    const lock = (locked: boolean) => {
      const current = app.getState().documents[id]!;

      app.setState({
        documents: {
          ...app.getState().documents,

          [id]: {
            ...current,

            doc: {
              ...current.doc,

              layers: current.doc.layers.map((l) => (l.id === 'paint' ? { ...l, locked } : l)),
            },
          },
        },
      });
    };

    lock(true);

    const enabled = fill.canFill(app.getState());

    const ok = await fill.fillSelection({ contents: 'black', opacity: 1, blendMode: 'normal' });

    lock(false);

    return {
      enabled,

      ok,

      same: app.getState().bufferStore.get('buf-paint') === state.bufferStore.get('buf-paint'),

      had: entry.history.undoLabels(),
    };
  });

  expect(refused).toEqual({ enabled: false, ok: false, same: true, had: [] });

  await selectRamp(page);

  const maskBefore = await buffer(page, 'mask-paint');

  const result = await page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

    const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];

    const masks = (await import('/src/state/actions/masks.ts' as string)) as Modules['masks'];

    const ref = (await import('/src/core/fill/fillReference.ts' as string)) as Modules['reference'];

    masks.setPaintTarget('mask');

    const state = store.getAppStore().getState();

    const doc = state.documents[state.activeDocumentId!]!.doc;

    const params = { color: [255, 0, 0] as const, opacity: 0.5, blendMode: 'screen' as const };

    const expected = ref.fillBlockReference(
      { pixels: state.bufferStore.get('mask-paint')!, width: 32, height: 32, channels: 1 },

      doc.selection!.alpha,

      params,
    );

    const ok = await fill.fillSelection({
      contents: 'color',

      color: '#ff0000',

      opacity: 0.5,

      blendMode: 'screen',
    });

    return {
      ok,

      expected: Array.from(expected),

      after: Array.from(store.getAppStore().getState().bufferStore.get('mask-paint')!),

      selection: Array.from(doc.selection!.alpha),

      paintUnchanged:
        store.getAppStore().getState().bufferStore.get('buf-paint') ===
        state.bufferStore.get('buf-paint'),
    };
  });

  expect(result.ok).toBe(true);

  expect(result.paintUnchanged).toBe(true);

  const bad = result.after.flatMap((v, i) =>
    Math.abs(v - result.expected[i]!) > 1 ? [`#${i}: ${v} vs ${result.expected[i]}`] : [],
  );

  expect(bad.slice(0, 20)).toEqual([]);

  // Unselected mask pixels keep their value; selected ones move towards the screen of grey 76.

  expect(result.after.filter((v, i) => result.selection[i] === 0 && v !== maskBefore[i])).toEqual(
    [],
  );

  expect(result.after.some((v, i) => v !== maskBefore[i])).toBe(true);

  await step(page, 'undo');

  expect(await buffer(page, 'mask-paint')).toEqual(maskBefore);

  await step(page, 'redo');

  expect(await buffer(page, 'mask-paint')).toEqual(result.after);
});

test('in Quick Mask, Fill paints the Quick Mask buffer and Stroke is disabled', async ({
  page,
}) => {
  await openDocument(page);

  await selectRect(page, 8, 9, 23, 22);

  const result = await page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

    const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];

    const selection = (await import(
      '/src/state/actions/selection.ts' as string
    )) as Modules['selection'];

    const app = store.getAppStore();

    const before = app.getState().bufferStore;

    const entered = selection.enterQuickMask();

    const state = app.getState();

    const enabled = [fill.canFill(state), fill.canStroke(state)];

    const filled = await fill.fillSelection({ contents: 'white', opacity: 1, blendMode: 'normal' });

    const white = selection.quickMaskAlpha()!.every((v) => v === 255);

    const stroked = await fill.strokeSelection({
      width: 2,

      location: 'center',

      color: '#000000',

      opacity: 1,

      blendMode: 'normal',
    });

    const unchanged = app.getState().bufferStore.get('buf-paint') === before.get('buf-paint');

    selection.exitQuickMask();

    return {
      entered,
      enabled,
      filled,
      white,
      stroked,
      unchanged,
      after: fill.canFill(app.getState()),
    };
  });

  expect(result).toEqual({
    entered: true,

    enabled: [true, false],

    filled: true,

    white: true,

    stroked: false,

    unchanged: true,

    after: true,
  });
});

for (const location of ['inside', 'center', 'outside'] as const) {
  test(`stroke ${location} changes pixels exactly where the morphology coverage is > 0`, async ({
    page,
  }) => {
    await openDocument(page);

    // Stroke the opaque black base so every covered pixel changes (white × coverage).

    await page.evaluate(async () => {
      const layers = (await import('/src/state/store.ts' as string)) as Modules['store'];

      const app = layers.getAppStore();

      const state = app.getState();

      const id = state.activeDocumentId!;

      const entry = state.documents[id]!;

      app.setState({
        documents: {
          ...state.documents,

          [id]: {
            ...entry,

            doc: { ...entry.doc, activeLayerId: 'base', selectedLayerIds: ['base'] },
          },
        },
      });
    });

    await selectRect(page, 8, 9, 23, 22);

    const before = await buffer(page, 'buf-base');

    const result = await page.evaluate(async (where) => {
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

      const fill = (await import('/src/state/actions/fill.ts' as string)) as Modules['fill'];

      const ref = (await import(
        '/src/core/fill/fillReference.ts' as string
      )) as Modules['reference'];

      const state = store.getAppStore().getState();

      const doc = state.documents[state.activeDocumentId!]!.doc;

      const coverage = ref.strokeCoverage(doc.selection!.alpha, 32, 32, 3, where);

      const ok = await fill.strokeSelection({
        width: 3,

        location: where,

        color: '#ffffff',

        opacity: 1,

        blendMode: 'normal',
      });

      return {
        ok,

        coverage: Array.from(coverage),

        after: Array.from(store.getAppStore().getState().bufferStore.get('buf-base')!),
      };
    }, location);

    expect(result.ok).toBe(true);

    const wrong: string[] = [];

    result.coverage.forEach((c, i) => {
      const changed = [0, 1, 2, 3].some((k) => result.after[i * 4 + k] !== before[i * 4 + k]);

      if (changed !== c > 0) wrong.push(`${i % 32},${Math.floor(i / 32)} cov ${c}`);

      // White over opaque black through coverage c gives grey c (±1 on the GPU).

      if (c > 0 && Math.abs(result.after[i * 4]! - c) > 1) wrong.push(`grey ${i}`);
    });

    expect(wrong.slice(0, 20)).toEqual([]);

    expect(result.coverage.some((c) => c > 0)).toBe(true);

    expect(await undoLabels(page)).toEqual(['Rectangular Marquee', 'Stroke']);

    await step(page, 'undo');

    expect(await buffer(page, 'buf-base')).toEqual(before);

    await step(page, 'redo');

    expect(await buffer(page, 'buf-base')).toEqual(result.after);
  });
}

test('Edit > Stroke needs a selection and strokes through its dialog', async ({ page }) => {
  await openDocument(page);

  const menubar = page.getByRole('menubar');

  await menubar.getByRole('menuitem', { name: 'Edit', exact: true }).click();

  await expect(page.locator('[data-item-id="edit.stroke"]')).toHaveAttribute(
    'aria-disabled',

    'true',
  );

  await page.keyboard.press('Escape');

  await selectRect(page, 8, 9, 23, 22);

  const before = await buffer(page, 'buf-paint');

  await menubar.getByRole('menuitem', { name: 'Edit', exact: true }).click();

  await page.locator('[data-item-id="edit.stroke"]').click();

  const dialog = page.locator('[data-dialog-id="stroke"]');

  await expect(dialog).toBeVisible();

  await dialog.getByTestId('stroke-width').fill('300');

  await expect(dialog.locator('[data-dialog-primary]')).toBeDisabled();

  await dialog.getByTestId('stroke-width').fill('2');

  await dialog.getByTestId('stroke-color').fill('#00ff00');

  await dialog.getByTestId('stroke-location-outside').click();

  await dialog.locator('[data-dialog-primary]').click();

  await expect(dialog).toBeHidden();

  expect(await undoLabels(page)).toEqual(['Rectangular Marquee', 'Stroke']);

  const after = await buffer(page, 'buf-paint');

  expect(after).not.toEqual(before);

  // Paint layer pixel (4, 10) is document (8, 8): just outside the top edge, now green.

  const i = (10 * 28 + 4) * 4;

  expect(after.slice(i, i + 4)).toEqual([0, 255, 0, 255]);

  await step(page, 'undo');

  expect(await buffer(page, 'buf-paint')).toEqual(before);
});
