import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 } });

async function box(page: Page, slot: string) {
  const rect = await page.locator(`[data-slot="${slot}"]`).boundingBox();
  if (!rect) throw new Error(`slot ${slot} has no layout box`);
  return rect;
}

function expectNear(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

async function rgbOf(page: Page, selector: string, property: 'backgroundColor' | 'color') {
  return page.locator(selector).evaluate((element, prop) => {
    const value = getComputedStyle(element)[prop];
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value);
    if (!match) throw new Error(`unparseable colour ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  }, property);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-slot="workspace"]')).toBeVisible();
});

test('slots have their specified sizes at 1280x800', async ({ page }) => {
  expectNear((await box(page, 'menu')).height, 24);
  expectNear((await box(page, 'options')).height, 32);
  expectNear((await box(page, 'toolbar')).width, 40);
  expectNear((await box(page, 'tabs')).height, 24);
  expectNear((await box(page, 'dock')).width, 280);
  expectNear((await box(page, 'status')).height, 22);

  // 1px chassis seams between regions; the grid fills the viewport exactly.
  const menu = await box(page, 'menu');
  const options = await box(page, 'options');
  const status = await box(page, 'status');
  expectNear(options.y - (menu.y + menu.height), 1);
  expectNear(status.y + status.height, 800);

  // The dock stacks Properties above Layers with a 1px seam.
  const properties = await box(page, 'properties');
  const layers = await box(page, 'layers');
  expect(properties.y).toBeLessThan(layers.y);
  expectNear(layers.y - (properties.y + properties.height), 1);
  await expect(page.locator('[data-slot="layers"] .caption')).toHaveText('LAYERS');
});

test('ruler tracks are 16px when shown and collapse when hidden', async ({ page }) => {
  const area = await box(page, 'canvas-area');
  const tabs = await box(page, 'tabs');

  // Hidden (the default): no ruler tracks, the pasteboard fills the area under the tabs.
  await expect(page.locator('[data-slot="ruler-top"]')).toBeHidden();
  await expect(page.locator('[data-slot="ruler-left"]')).toBeHidden();
  let canvas = await box(page, 'canvas');
  expectNear(canvas.x, area.x);
  expectNear(canvas.width, area.width);
  expectNear(canvas.y - (tabs.y + tabs.height), 1);
  expectNear(canvas.y + canvas.height, area.y + area.height);

  // Shown: 16px rulers top and left with 1px seams, the pasteboard gives up exactly that room.
  await page.keyboard.press('Control+r');
  await expect(page.locator('[data-slot="ruler-top"]')).toBeVisible();
  const top = await box(page, 'ruler-top');
  const left = await box(page, 'ruler-left');
  expectNear(top.height, 16);
  expectNear(left.width, 16);
  canvas = await box(page, 'canvas');
  expectNear(canvas.x, area.x + 16 + 1);
  expectNear(canvas.y, tabs.y + tabs.height + 1 + 16 + 1);
  expectNear(canvas.x + canvas.width, area.x + area.width);
  expectNear(canvas.y + canvas.height, area.y + area.height);

  // Hidden again: the tracks collapse back.
  await page.keyboard.press('Control+r');
  await expect(page.locator('[data-slot="ruler-top"]')).toBeHidden();
  canvas = await box(page, 'canvas');
  expectNear(canvas.x, area.x);
  expectNear(canvas.y - (tabs.y + tabs.height), 1);
});

for (const theme of ['carbon', 'lab'] as const) {
  test(`pasteboard is neutral and untextured in ${theme}`, async ({ page }) => {
    await page.evaluate((name) => {
      document.documentElement.dataset['theme'] = name;
    }, theme);
    const token = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--pasteboard').trim(),
    );
    expect(token).toMatch(/^#[0-9a-f]{6}$/i);
    const [r, g, b] = await rgbOf(page, '[data-slot="canvas"]', 'backgroundColor');
    expect(r).toBe(g);
    expect(g).toBe(b);
    expect(`#${[r, g, b].map((c) => c!.toString(16).padStart(2, '0')).join('')}`).toBe(
      token.toLowerCase(),
    );
    const textures = await page
      .locator('[data-slot="canvas"]')
      .evaluate((element) => [
        getComputedStyle(element).backgroundImage,
        getComputedStyle(element, '::before').backgroundImage,
      ]);
    expect(textures).toEqual(['none', 'none']);
  });
}

test('fonts load from local bundles only', async ({ page }) => {
  const external: string[] = [];
  page.on('request', (request) => {
    const { hostname, protocol } = new URL(request.url());
    const local = hostname === 'localhost' || hostname === '127.0.0.1';
    if (!local && protocol !== 'data:' && protocol !== 'blob:') external.push(request.url());
  });
  await page.goto('/');
  const loaded = await page.evaluate(async () => {
    await Promise.all([
      document.fonts.load('12px "Space Grotesk Variable"'),
      document.fonts.load('10px "JetBrains Mono Variable"'),
      document.fonts.load('700 18px "Doto"'),
    ]);
    return [
      document.fonts.check('12px "Space Grotesk Variable"'),
      document.fonts.check('10px "JetBrains Mono Variable"'),
      document.fonts.check('700 18px "Doto"'),
    ];
  });
  expect(loaded).toEqual([true, true, true]);
  await page.waitForLoadState('networkidle');
  expect(external).toEqual([]);

  const family = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(family.replace(/["']/g, '').startsWith('Space Grotesk')).toBe(true);
  expect(await page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('12px');
});

test('dragging the dock handle resizes the dock within 240-480px', async ({ page }) => {
  const handle = await box(page, 'dock-handle');
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y, { steps: 5 });
  expectNear((await box(page, 'dock')).width, 380);
  await page.mouse.move(x - 600, y, { steps: 5 });
  expectNear((await box(page, 'dock')).width, 480);
  await page.mouse.move(x + 400, y, { steps: 5 });
  expectNear((await box(page, 'dock')).width, 240);
  await page.mouse.up();

  // The pasteboard absorbs the change; the toolbar stays fixed.
  expectNear((await box(page, 'toolbar')).width, 40);
});

test('the dock handle is keyboard-resizable', async ({ page }) => {
  const handle = page.locator('[data-slot="dock-handle"]');
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  expectNear((await box(page, 'dock')).width, 288);
  await expect(handle).toHaveAttribute('aria-valuenow', '288');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expectNear((await box(page, 'dock')).width, 272);
  await page.keyboard.press('End');
  expectNear((await box(page, 'dock')).width, 480);
  await page.keyboard.press('ArrowLeft');
  expectNear((await box(page, 'dock')).width, 480);
  await page.keyboard.press('Home');
  expectNear((await box(page, 'dock')).width, 240);
  await page.keyboard.press('ArrowRight');
  expectNear((await box(page, 'dock')).width, 240);
});
