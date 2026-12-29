import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type Document = import('../../src/core/document/types.ts').Document;

test.use({ viewport: { width: 1280, height: 800 } });

const SIZE = 24;
/** Screen px per document px in the test view. */
const ZOOM = 10;
const COVER = { x: 16, y: 16, size: 8, rgba: [255, 0, 255, 255] };

/** Base layer pixel: non-linear channels so averages are not trivially integral. */
function basePixel(x: number, y: number): [number, number, number, number] {
  return [(x * x * 3) % 256, (y * 37 + x) % 256, (x * 11 + y * y) % 256, 255];
}

/** Hand-computed alpha-weighted mean (all opaque here) over the window, clipped at the edges. */
function expectedMean(cx: number, cy: number, size: number): string {
  const r = Math.floor(size / 2);
  const sums = [0, 0, 0];
  let n = 0;
  for (let y = Math.max(0, cy - r); y <= Math.min(SIZE - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(SIZE - 1, cx + r); x++) {
      const covered =
        x >= COVER.x && y >= COVER.y && x < COVER.x + COVER.size && y < COVER.y + COVER.size;
      const p = covered ? COVER.rgba : basePixel(x, y);
      for (let c = 0; c < 3; c++) sums[c]! += p[c]!;
      n++;
    }
  }
  return `#${sums
    .map((s) =>
      Math.round(s / n)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function hexOf(p: readonly number[]): string {
  return `#${p
    .slice(0, 3)
    .map((c) => c.toString(16).padStart(2, '0'))
    .join('')}`;
}

/** Opens the two-layer fixture (base active, opaque magenta cover above) at 1000 %. */
async function openFixture(page: Page): Promise<string> {
  const base: number[] = [];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) base.push(...basePixel(x, y));
  const cover: number[] = [];
  for (let i = 0; i < COVER.size * COVER.size; i++) cover.push(...COVER.rgba);
  const id = await page.evaluate(
    async ({ size, basePixels, coverPixels, c }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const layer = {
        visible: true,
        locked: false,
        opacity: 1,
        mask: null,
        clipped: false,
        kind: 'pixel' as const,
        blendMode: 'normal' as const,
      };
      const doc: Document = {
        id: 'eyedropper-fixture',
        name: 'Fixture',
        width: size,
        height: size,
        ppi: 72,
        layers: [
          {
            ...layer,
            id: 'base',
            name: 'Base',
            buffer: 'buf-base',
            width: size,
            height: size,
            offsetX: 0,
            offsetY: 0,
          },
          {
            ...layer,
            id: 'cover',
            name: 'Cover',
            buffer: 'buf-cover',
            width: c.size,
            height: c.size,
            offsetX: c.x,
            offsetY: c.y,
          },
        ],
        activeLayerId: 'base',
        selectedLayerIds: ['base'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      };
      return documents.openLoadedDocument({
        doc,
        name: 'Fixture',
        filePath: 'C:/fixture.pvs',
        buffers: new Map([
          ['buf-base', new Uint8ClampedArray(basePixels)],
          ['buf-cover', new Uint8ClampedArray(coverPixels)],
        ]),
      });
    },
    { size: SIZE, basePixels: base, coverPixels: cover, c: COVER },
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
    async ({ docId, zoom }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const v = state.getViewport(docId)!;
      state.setViewport(docId, { ...v, zoom, panX: 40, panY: 40 });
    },
    { docId: id, zoom: ZOOM },
  );
  await expect(surface(page)).toBeVisible();
  return id;
}

/** Client position of the centre of document pixel (x, y). */
async function pixelPoint(page: Page, id: string, x: number, y: number) {
  return page.evaluate(
    async ({ docId, px, py }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const geometry = (await import('/src/core/geometry/viewport.ts' as string)) as ViewportModule;
      const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
      const s = geometry.docToScreen(state.getViewport(docId)!, { x: px + 0.5, y: py + 0.5 });
      return { x: rect.left + s.x, y: rect.top + s.y };
    },
    { docId: id, px: x, py: y },
  );
}

async function clickPixel(page: Page, id: string, x: number, y: number, alt = false) {
  const point = await pixelPoint(page, id, x, y);
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.click(point.x, point.y);
  if (alt) await page.keyboard.up('Alt');
}

async function colors(page: Page): Promise<{ fg: string; bg: string }> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return { ...store.getAppStore().getState().colors };
  });
}

async function setOptions(page: Page, options: Record<string, string>) {
  await page.evaluate(async (values) => {
    const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
    for (const [key, value] of Object.entries(values)) {
      registry.setToolOption('eyedropper', key, value);
    }
  }, options);
}

const surface = (page: Page) => page.locator('[data-slot="canvas-surface"]');

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('color-swatches')).toBeVisible();
});

test.describe('Eyedropper', () => {
  test('I selects the tool and the options bar offers sample size and layers', async ({ page }) => {
    await openFixture(page);
    await expect(surface(page)).toBeVisible();
    await page.keyboard.press('i');
    const bar = page.locator('[data-slot="options"]');
    await expect(bar).toHaveAttribute('data-tool', 'eyedropper');
    const activeToolId = await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      return store.getAppStore().getState().activeToolId;
    });
    expect(activeToolId).toBe('eyedropper');
    await expect(bar.getByRole('combobox', { name: 'Sample Size' })).toHaveValue('1');
    await expect(bar.getByRole('combobox', { name: 'Sample', exact: true })).toHaveValue('all');
  });

  test('point and 5 × 5 samples equal the hand-computed means, clipped at the edges', async ({
    page,
  }) => {
    const id = await openFixture(page);
    await page.keyboard.press('i');

    await clickPixel(page, id, 7, 9);
    expect((await colors(page)).fg).toBe(hexOf(basePixel(7, 9)));

    await setOptions(page, { sampleSize: '5' });
    await clickPixel(page, id, 10, 12);
    expect((await colors(page)).fg).toBe(expectedMean(10, 12, 5));
    // The expectation is not a single pixel's colour: the average really averages.
    expect(expectedMean(10, 12, 5)).not.toBe(hexOf(basePixel(10, 12)));

    await clickPixel(page, id, 0, 0);
    expect((await colors(page)).fg).toBe(expectedMean(0, 0, 5));

    // The window straddles the magenta cover: All Layers mixes it in.
    await clickPixel(page, id, 15, 15);
    expect((await colors(page)).fg).toBe(expectedMean(15, 15, 5));

    await setOptions(page, { sampleSize: '11' });
    await clickPixel(page, id, 23, 3);
    expect((await colors(page)).fg).toBe(expectedMean(23, 3, 11));
  });

  test('hover previews the same color that a click picks', async ({ page }, testInfo) => {
    const id = await openFixture(page);
    await page.keyboard.press('i');
    await expect(surface(page)).toHaveCSS(
      'cursor',
      /(?:eyedropper\.svg|%23eyedropper).*crosshair$/,
    );

    const point = await pixelPoint(page, id, 20, 20);
    await page.mouse.move(point.x, point.y);
    const swatch = page.locator('[data-cursor-preview="eyedropper"]');
    await expect(swatch).toBeVisible();
    await expect(swatch).toHaveCSS('pointer-events', 'none');
    await expect(swatch).toHaveCSS('background-color', 'rgb(255, 0, 255)');
    expect((await colors(page)).fg).toBe('#000000');
    await testInfo.attach('eyedropper-preview', {
      body: await page.locator('[data-slot="canvas"]').screenshot({
        path: testInfo.outputPath('eyedropper-preview.png'),
      }),
      contentType: 'image/png',
    });

    await setOptions(page, { sampleLayers: 'current' });
    await expect(swatch).toHaveCSS(
      'background-color',
      `rgb(${basePixel(20, 20).slice(0, 3).join(', ')})`,
    );
    await page.mouse.click(point.x, point.y);
    expect((await colors(page)).fg).toBe(hexOf(basePixel(20, 20)));

    await setOptions(page, { sampleLayers: 'all', sampleSize: '5' });
    const edge = await pixelPoint(page, id, 15, 15);
    await page.mouse.move(edge.x, edge.y);
    await expect
      .poll(() =>
        swatch.evaluate((element) => {
          const [r, g, b] = getComputedStyle(element).backgroundColor.match(/\d+/g)!.map(Number);
          return [r, g, b].map((channel) => channel!.toString(16).padStart(2, '0')).join('');
        }),
      )
      .toBe(expectedMean(15, 15, 5).slice(1));
    await page.mouse.click(edge.x, edge.y);
    expect((await colors(page)).fg).toBe(expectedMean(15, 15, 5));

    const outside = await pixelPoint(page, id, 26, 20);
    await page.mouse.move(outside.x, outside.y);
    await expect(swatch).toBeHidden();
  });

  test('Current Layer ignores the layers above; All Layers sees them', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('i');

    await clickPixel(page, id, 20, 20);
    expect((await colors(page)).fg).toBe('#ff00ff');

    await setOptions(page, { sampleLayers: 'current' });
    await clickPixel(page, id, 20, 20);
    expect((await colors(page)).fg).toBe(hexOf(basePixel(20, 20)));
  });

  test('Alt-click samples into the background colour', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('i');
    await clickPixel(page, id, 3, 4, true);
    expect(await colors(page)).toEqual({ fg: '#000000', bg: hexOf(basePixel(3, 4)) });
  });

  test('a fully transparent sample leaves the colour unchanged', async ({ page }) => {
    const id = await openFixture(page);
    await page.keyboard.press('i');
    await setOptions(page, { sampleLayers: 'current' });
    // Make the base layer transparent under the click.
    await page.evaluate(async () => {
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;
      const state = store.getAppStore().getState();
      const doc = Object.values(state.documents)[0]!.doc;
      const base = doc.layers[0]!;
      if (base.kind !== 'pixel') throw new Error('expected a pixel layer');
      const pixels = new Uint8ClampedArray(state.bufferStore.get(base.buffer)!);
      pixels[(5 * base.width + 5) * 4 + 3] = 0;
      state.bufferStore.set(base.buffer, pixels);
    });
    await clickPixel(page, id, 5, 5);
    expect((await colors(page)).fg).toBe('#000000');
  });
});

test.describe('Colour picker', () => {
  const dialog = (page: Page) => page.getByRole('dialog');

  test('editing hex updates RGB and HSB, and OK applies to the clicked swatch', async ({
    page,
  }) => {
    await page.getByTestId('swatch-fg').click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('heading')).toHaveText('Foreground Colour');
    await expect(page.getByTestId('picker-previous')).toHaveAttribute('data-color', '#000000');

    const hex = dialog(page).getByRole('textbox', { name: 'Hex' });
    await expect(hex).toBeFocused();
    await hex.fill('#3366CC');
    await hex.press('Enter');
    await expect(dialog(page)).toBeVisible();

    const field = (name: string) => dialog(page).getByRole('spinbutton', { name, exact: true });
    await expect(field('Red')).toHaveValue('51');
    await expect(field('Green')).toHaveValue('102');
    await expect(field('Blue')).toHaveValue('204');
    await expect(field('Hue')).toHaveValue(/^220/);
    await expect(field('Saturation')).toHaveValue(/^75/);
    await expect(field('Brightness')).toHaveValue(/^80/);
    await expect(page.getByTestId('picker-new')).toHaveAttribute('data-color', '#3366cc');

    // Shorthand applies on commit; RGB edits update hex.
    await hex.fill('f80');
    await hex.press('Tab');
    await expect(field('Red')).toHaveValue('255');
    await expect(field('Green')).toHaveValue('136');
    await field('Blue').fill('17');
    await field('Blue').press('Enter');
    await expect(hex).toHaveValue('FF8811');
    await expect(field('Hue')).toHaveValue('30');

    // HSB edits update RGB and hex.
    await field('Hue').fill('120');
    await field('Hue').press('Enter');
    await expect(field('Green')).toHaveValue('255');
    await expect(field('Red')).toHaveValue('17');

    await dialog(page).getByRole('button', { name: 'OK' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await colors(page)).toEqual({ fg: '#11ff11', bg: '#ffffff' });
  });

  test('the background swatch opens its own colour; Cancel keeps it', async ({ page }) => {
    await page.getByTestId('swatch-bg').click();
    await expect(dialog(page).getByRole('heading')).toHaveText('Background Colour');
    const hex = dialog(page).getByRole('textbox', { name: 'Hex' });
    await expect(hex).toHaveValue('FFFFFF');
    await hex.fill('123456');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    expect(await colors(page)).toEqual({ fg: '#000000', bg: '#ffffff' });

    await page.getByTestId('swatch-bg').click();
    await dialog(page).getByRole('textbox', { name: 'Hex' }).fill('123456');
    await page.keyboard.press('Enter');
    // Enter in the hex field commits the field only; a second Enter (on the dialog) is OK.
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('button', { name: 'OK' }).press('Enter');
    expect(await colors(page)).toEqual({ fg: '#000000', bg: '#123456' });
  });

  test('the field and hue strip set saturation, brightness and hue', async ({ page }) => {
    await page.getByTestId('swatch-fg').click();
    const field = (name: string) => dialog(page).getByRole('spinbutton', { name, exact: true });
    const strip = page.getByTestId('picker-strip');
    const box = (await strip.boundingBox())!;
    // Halfway down the strip: hue 180 (top = 360/0).
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const sb = (await page.getByTestId('picker-field').boundingBox())!;
    await page.mouse.click(sb.x + sb.width - 0.5, sb.y + 0.5);
    await expect(field('Saturation')).toHaveValue('100');
    await expect(field('Brightness')).toHaveValue('100');
    await expect(field('Hue')).toHaveValue(/^1(79|80)/);
    await expect(field('Red')).toHaveValue('0');
    await expect(field('Green')).toHaveValue('255');
  });
});
