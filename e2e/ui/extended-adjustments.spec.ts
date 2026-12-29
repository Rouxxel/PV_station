import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ExtendedAdjustmentType } from '../../src/core/adjustments/extended';
import type { CanvasViewProbe } from '../../src/app/canvas/CanvasView';

declare const process: { env: Record<string, string | undefined> };

const LABELS = {
  contrast: 'Contrast',
  highlights: 'Highlights',
  shadows: 'Shadows',
  lux: 'Lux',
  warmth: 'Warmth',
  tint: 'Tint',
  splitTone: 'Split Tone',
  fade: 'Fade',
  vignette: 'Vignette',
} satisfies Record<ExtendedAdjustmentType, string>;

const TYPES = Object.keys(LABELS) as ExtendedAdjustmentType[];
const WIDTH = 40;
const HEIGHT = 32;
const LEGACY = ['HSL', 'Curves', 'Levels', 'Exposure'];

test.use({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });

async function openDocument(page: Page, width: number, height: number): Promise<void> {
  await page.goto('/');
  await page.evaluate(
    async ({ width, height }) => {
      const native = (await import(
        '/src/io/native.ts' as string
      )) as typeof import('../../src/io/native');
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as typeof import('../../src/state/actions/documents');
      native.resetVirtualFileSystem();
      native.setDialogResponder(() => '/virtual/extended-adjustments.pvs');
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          // Mirror the two sides so both can be compared against the same unmasked input.
          const tone = Math.round((Math.min(x, width - 1 - x) / width) * 220 + (y / height) * 50);
          pixels[i] = 40 + tone;
          pixels[i + 1] = 70 + tone;
          pixels[i + 2] = 100 + tone;
          pixels[i + 3] = 255;
        }
      }
      documents.newDocumentFromPixels({ name: 'Extended', width, height, pixels });
    },
    { width, height },
  );
  await expect(page.getByRole('tab')).toHaveCount(1);
}

const saveStatus = (page: Page) => page.locator('[data-slot="status"] [data-cell="save"]');
const footerMenu = (page: Page) => page.getByTestId('new-adjustment-menu');
const control = (page: Page, name: string) => page.getByTestId(name).getByRole('slider');

async function openLayerMenu(page: Page) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New Adjustment Layer', exact: true }).hover();
  return page.getByRole('menu', { name: 'New Adjustment Layer', exact: true });
}

async function addAdjustment(page: Page, type: ExtendedAdjustmentType, fromFooter: boolean) {
  if (fromFooter) await page.getByTestId('new-adjustment-button').click();
  const menu = fromFooter ? footerMenu(page) : await openLayerMenu(page);
  const item = menu.getByRole('menuitem', { name: LABELS[type], exact: true });
  await expect(item).toBeInViewport({ ratio: 1 });
  await item.click();
  const panel = page.getByRole('region', { name: 'Properties', exact: true });
  await expect(panel.locator('[data-adjustment]')).toHaveAttribute('data-adjustment', type);
}

async function pressCommand(page: Page, command: string) {
  await page.locator('[data-slot="status"]').click({ position: { x: 8, y: 8 } });
  await page.keyboard.press(command);
}

async function dragControl(page: Page, slider: Locator, dx: number, dy = 0) {
  await slider.scrollIntoViewIfNeeded();
  const box = await slider.boundingBox();
  if (!box) throw new Error('Adjustment control has no bounds');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
}

async function adjustmentState(page: Page) {
  return page.evaluate(async () => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const { findLayer } = (await import(
      '/src/core/document/ops.ts' as string
    )) as typeof import('../../src/core/document/ops');
    const { adjustmentPreviewStore } = (await import(
      '/src/state/actions/adjustments.ts' as string
    )) as typeof import('../../src/state/actions/adjustments');
    const state = getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const layer = findLayer(entry.doc.layers, entry.doc.activeLayerId!);
    if (layer?.kind !== 'adjustment') throw new Error('No active adjustment');
    const preview = adjustmentPreviewStore.getState().preview;
    return {
      adjustment: layer.adjustment,
      dirty: entry.dirty,
      undo: entry.history.undoLabels(),
      preview: preview?.params ?? null,
    };
  });
}

async function composite(page: Page) {
  return page.evaluate(async () => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const { Renderer } = (await import(
      '/src/render/renderer.ts' as string
    )) as typeof import('../../src/render/renderer');
    const state = getAppStore().getState();
    const { doc } = state.documents[state.activeDocumentId!]!;
    const renderer = new Renderer({ passes: [] });
    renderer.attach(document.createElement('canvas'));
    try {
      renderer.setDocument(doc, state.bufferStore);
      return { layers: doc.layers, pixels: Array.from(renderer.readComposite()) };
    } finally {
      renderer.dispose();
    }
  });
}

for (const type of TYPES) {
  test(`${LABELS[type]} previews before release and commits one undoable edit`, async ({
    page,
  }) => {
    await openDocument(page, WIDTH, HEIGHT);
    await addAdjustment(page, type, TYPES.indexOf(type) % 2 === 0);
    await pressCommand(page, 'Control+s');
    await expect(saveStatus(page)).toHaveText('SAVED');
    const before = await adjustmentState(page);
    const slider = control(
      page,
      type === 'splitTone' ? 'splitTone-shadowAmount' : `${type}-amount`,
    );
    await expect(slider).toHaveAttribute('aria-valuenow', '0');
    await dragControl(page, slider, 42);

    const during = await adjustmentState(page);
    expect(during).toMatchObject({
      adjustment: before.adjustment,
      dirty: false,
      undo: before.undo,
    });
    expect(during.preview).not.toBeNull();
    expect(during.preview).not.toEqual(before.adjustment.params);
    const liveValue = Number(await slider.getAttribute('aria-valuenow'));
    expect(liveValue).toBeGreaterThan(0);
    await page.mouse.up();

    const after = await adjustmentState(page);
    expect(after.adjustment.params).toEqual(during.preview);
    expect(after).toMatchObject({
      dirty: true,
      undo: [...before.undo, 'Adjustment'],
      preview: null,
    });
    await pressCommand(page, 'Control+z');
    expect((await adjustmentState(page)).adjustment).toEqual(before.adjustment);
    await pressCommand(page, 'Control+Shift+z');
    expect((await adjustmentState(page)).adjustment).toEqual(after.adjustment);
  });
}

test('all nine edited adjustments and a blended partial mask survive save, close and reopen pixel-identically', async ({
  page,
}) => {
  await openDocument(page, WIDTH, HEIGHT);
  for (const type of TYPES.slice(0, -1)) {
    await addAdjustment(page, type, false);
    if (type === 'splitTone') {
      const shadows = control(page, 'splitTone-shadowHue');
      const highlights = control(page, 'splitTone-highlightHue');
      await expect(shadows).toHaveAttribute('aria-valuenow', '220');
      await expect(highlights).toHaveAttribute('aria-valuenow', '45');
      await shadows.press('Home');
      await shadows.press('ArrowLeft');
      await expect(shadows).toHaveAttribute('aria-valuenow', '359');
      await dragControl(page, highlights, 0, -25);
      await page.mouse.up();
      await expect(highlights).toHaveAttribute('aria-valuenow', '70');
      await control(page, 'splitTone-shadowAmount').press('End');
      await control(page, 'splitTone-highlightAmount').press('End');
    } else {
      await control(page, `${type}-amount`).press('PageUp');
    }
  }
  const initial = await composite(page);

  await addAdjustment(page, 'vignette', false);
  await control(page, 'vignette-amount').press('End');
  await page.evaluate(async () => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const layers = (await import(
      '/src/state/actions/layers.ts' as string
    )) as typeof import('../../src/state/actions/layers');
    const { addMask } = (await import(
      '/src/state/actions/masks.ts' as string
    )) as typeof import('../../src/state/actions/masks');
    const { setSelection } = (await import(
      '/src/state/actions/selection.ts' as string
    )) as typeof import('../../src/state/actions/selection');
    const { rasterizeRect } = (await import(
      '/src/core/selection/rasterize.ts' as string
    )) as typeof import('../../src/core/selection/rasterize');
    const state = getAppStore().getState();
    const { width, height } = state.documents[state.activeDocumentId!]!.doc;
    const bounds = { x: width / 2, y: 0, width: width / 2, height };
    setSelection({
      width,
      height,
      bounds,
      alpha: rasterizeRect(width, height, bounds, { antiAlias: false }),
    });
    addMask('selection');
    setSelection(null);
    layers.setBlendMode('multiply');
    layers.setOpacity(0.55);
  });
  const edited = await composite(page);
  const left = (pixels: number[]) => pixels.slice(0, 4);
  const right = (pixels: number[]) => pixels.slice((WIDTH - 1) * 4, WIDTH * 4);
  expect(left(edited.pixels)).toEqual(left(initial.pixels));
  expect(right(edited.pixels)).not.toEqual(right(initial.pixels));
  expect(edited.layers.at(-1)).toMatchObject({
    adjustment: { type: 'vignette', params: { amount: 100 } },
    opacity: 0.55,
    blendMode: 'multiply',
    mask: { enabled: true },
  });

  await pressCommand(page, 'Control+s');
  await expect(saveStatus(page)).toHaveText('SAVED');
  await pressCommand(page, 'Control+w');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await pressCommand(page, 'Control+o');
  await expect(page.getByRole('tab')).toHaveAccessibleName('extended-adjustments');
  await expect(saveStatus(page)).toHaveText('SAVED');
  expect(await composite(page)).toEqual(edited);
  await expect(control(page, 'vignette-amount')).toHaveAttribute('aria-valuenow', '100');
});

test('4K Warmth drag presents the live screen-space adjustment before one commit', async ({
  page,
}) => {
  test.slow();
  await openDocument(page, 3840, 2160);
  await addAdjustment(page, 'warmth', true);

  // Leave the actual canvas view in charge of drawing but flush each measured frame synchronously.
  await page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    window.requestAnimationFrame = () => 0;
  });
  const slider = control(page, 'warmth-amount');
  const before = await adjustmentState(page);
  await dragControl(page, slider, 38);
  const liveFrame = await page.evaluate(async () => {
    const { Renderer } = (await import(
      '/src/render/renderer.ts' as string
    )) as typeof import('../../src/render/renderer');
    const probe = (window as Window & { __pvCanvas?: CanvasViewProbe }).__pvCanvas!;
    // Count the actual fast-path return while flushing the UI renderer for this pointer sample.
    const prototype = Renderer.prototype as unknown as {
      prepareLiveAdjustmentPreview: (...args: unknown[]) => unknown;
    };
    const original = prototype.prepareLiveAdjustmentPreview;
    let fastPath = false;
    prototype.prepareLiveAdjustmentPreview = function (...args) {
      const result = original.apply(this, args);
      fastPath ||= result !== null;
      return result;
    };
    try {
      const drew = probe.flush();
      return { drew, fastPath };
    } finally {
      prototype.prepareLiveAdjustmentPreview = original;
    }
  });
  expect(liveFrame).toEqual({ drew: true, fastPath: true });
  const during = await adjustmentState(page);
  expect(during.undo).toEqual(before.undo);
  expect(during.adjustment).toEqual(before.adjustment);
  expect(during.preview).not.toBeNull();
  await page.mouse.up();
  expect((await adjustmentState(page)).undo).toEqual([...before.undo, 'Adjustment']);
});

test('all menu entries fit at 1280×800 and Split Tone is usable in both themes', async ({
  page,
}) => {
  await openDocument(page, WIDTH, HEIGHT);
  const topMenu = await openLayerMenu(page);
  await expect(topMenu.getByRole('menuitem')).toHaveText([...LEGACY, ...Object.values(LABELS)]);
  await expect(topMenu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('End');
  const lastItem = topMenu.getByRole('menuitem', { name: 'Vignette' });
  await expect(lastItem).toBeFocused();
  await expect(lastItem).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await addAdjustment(page, 'splitTone', true);
  await control(page, 'splitTone-shadowAmount').press('PageUp');
  await control(page, 'splitTone-highlightAmount').press('PageUp');
  await page.getByTestId('new-adjustment-button').click();
  await expect(footerMenu(page)).toBeInViewport({ ratio: 1 });

  const output = process.env['PW_LOCAL_ADJUSTMENT_SCREENSHOTS'];
  for (const theme of ['carbon', 'lab'] as const) {
    await page.evaluate(async (theme) => {
      const { setTheme } = (await import(
        '/src/state/actions/ui.ts' as string
      )) as typeof import('../../src/state/actions/ui');
      setTheme(theme);
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(footerMenu(page).getByRole('menuitem')).toHaveText([
      ...LEGACY,
      ...Object.values(LABELS),
    ]);
    for (const field of ['shadowHue', 'shadowAmount', 'highlightHue', 'highlightAmount']) {
      await expect(control(page, `splitTone-${field}`)).toBeInViewport({ ratio: 1 });
    }
    if (output) await page.screenshot({ path: `${output}/F-14-${theme}.png` });
  }
});
