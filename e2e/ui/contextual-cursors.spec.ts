import { expect, test, type Page } from '@playwright/test';

type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type UiModule = typeof import('../../src/state/actions/ui.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });

const canvas = (page: Page) => page.locator('[data-slot="canvas-surface"]');
const pasteboard = (page: Page) => page.locator('[data-slot="canvas"]');
const preview = (page: Page) => pasteboard(page).locator('.cursor-preview');

async function setView(page: Page, id: string, cssZoom: number) {
  await page.evaluate(
    async ({ id, cssZoom }) => {
      const viewports = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const view = viewports.getViewport(id)!;
      const dpr = view.devicePixelRatio;
      viewports.setViewport(id, { ...view, zoom: cssZoom * dpr, panX: 48 * dpr, panY: 48 * dpr });
    },
    { id, cssZoom },
  );
}

test('paint cursors track position, zoom and size while temporary tools keep their cursors', async ({
  page,
}, testInfo) => {
  await page.goto('/');
  await expect(canvas(page)).toHaveCSS('cursor', 'default');
  const id = await page.evaluate(async () => {
    const docs = (await import('/src/state/actions/documents.ts' as string)) as DocumentsModule;
    return docs.newDocument({
      name: 'Cursor preview',
      width: 100,
      height: 80,
      background: 'white',
    });
  });
  await page.waitForFunction(async (id) => {
    const viewports = (await import(
      '/src/app/canvas/viewportState.ts' as string
    )) as ViewportStateModule;
    return viewports.getViewport(id)?.devicePixelRatio === 2;
  }, id);
  await setView(page, id, 4);

  await page.keyboard.press('b');
  await expect(canvas(page)).toHaveCSS('cursor', /(?:brush\.svg|%23brush).*crosshair$/);
  const { x, y } = (await canvas(page).boundingBox())!;
  await page.mouse.move(x + 208, y + 168);
  const outline = preview(page);
  await expect(outline).toHaveAttribute('data-cursor-preview', 'brush');
  await expect(outline).toHaveCSS('pointer-events', 'none');
  await expect(outline).toHaveCSS('width', '120px');
  await expect(outline).toBeVisible();
  await expect(outline).toHaveCSS('border-radius', '50%');
  const box = (await outline.boundingBox())!;
  expect(box.x + box.width / 2).toBeCloseTo(x + 208);
  expect(box.y + box.height / 2).toBeCloseTo(y + 168);

  // Keyboards and the options bar share the same setting; the pointer can stay still.
  const size = page.locator('[data-slot="options"]').getByRole('spinbutton', { name: 'Size' });
  await page.keyboard.press(']');
  await expect(size).toHaveValue('40');
  await expect(outline).toHaveCSS('width', '160px');
  await setView(page, id, 2);
  await expect(outline).toHaveCSS('width', '80px');
  await testInfo.attach('brush-preview', {
    body: await pasteboard(page).screenshot({ path: testInfo.outputPath('brush-preview.png') }),
    contentType: 'image/png',
  });

  await page.keyboard.down('Space');
  await expect(canvas(page)).toHaveCSS('cursor', 'grab');
  await expect(outline).toBeHidden();
  await page.keyboard.up('Space');
  await expect(outline).toBeVisible();

  await page.keyboard.down('ControlOrMeta');
  await expect(canvas(page)).toHaveCSS('cursor', 'move');
  await expect(outline).toBeHidden();
  await page.keyboard.up('ControlOrMeta');
  await expect(outline).toBeVisible();

  // Changing the other paint tool's shape updates the stationary Brush outline too.
  await page.evaluate(async () => {
    const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
    registry.setToolOption('eraser', 'shape', 'square');
  });
  await expect(outline).toHaveAttribute('data-brush-shape', 'square');
  await expect(outline).toHaveCSS('border-radius', '0px');
  await expect(outline).toHaveCSS('width', '80px');

  await page.keyboard.press('e');
  await expect(outline).toHaveAttribute('data-brush-shape', 'square');
  await expect(canvas(page)).toHaveCSS('cursor', /(?:eraser\.svg|%23eraser).*crosshair$/);
  await expect(outline).toHaveAttribute('data-cursor-preview', 'eraser');
  await expect(outline).toHaveCSS('width', '60px');
  await page.evaluate(async () => {
    const ui = (await import('/src/state/actions/ui.ts' as string)) as UiModule;
    ui.setTheme('lab');
  });
  await expect(page.locator('[data-theme="lab"]')).toBeVisible();
  await expect(canvas(page)).toHaveCSS('cursor', /(?:eraser\.svg|%23eraser).*crosshair$/);
  await testInfo.attach('eraser-preview', {
    body: await pasteboard(page).screenshot({ path: testInfo.outputPath('eraser-preview.png') }),
    contentType: 'image/png',
  });

  await page.mouse.down();
  await page.mouse.move(x - 10, y + 168);
  await expect(outline).toBeHidden();
  await page.mouse.up();
  await page.mouse.move(x + 208, y + 168);
  await expect(outline).toBeVisible();

  await page.keyboard.press('h');
  await expect(canvas(page)).toHaveCSS('cursor', 'grab');
  await expect(outline).toBeHidden();
});
