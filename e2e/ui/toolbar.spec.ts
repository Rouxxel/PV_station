import { expect, test, type Page } from '@playwright/test';

type ToolbarHarness = typeof import('../../src/test/harness/toolbar.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');

test.use({ viewport: { width: 1280, height: 800 } });

const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const toolButton = (page: Page, name: string) =>
  toolbar(page).getByRole('button', { name, exact: true });
const optionsBar = (page: Page) => page.getByRole('region', { name: 'Tool options' });
const toolName = (page: Page) => page.getByTestId('options-tool-name');

/** Ids of the toolbar buttons currently latched (`aria-pressed="true"`). */
async function latched(page: Page): Promise<string[]> {
  return toolbar(page)
    .locator('button[aria-pressed="true"]')
    .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('data-tool') ?? ''));
}

async function swatchColors(page: Page): Promise<{ fg: string | null; bg: string | null }> {
  return {
    fg: await page.getByTestId('swatch-fg').getAttribute('data-color'),
    bg: await page.getByTestId('swatch-bg').getAttribute('data-color'),
  };
}

test.describe('in the app', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(toolbar(page)).toBeVisible();
  });

  test('lists the registered tools with 28×28 icon buttons in a 40px strip', async ({ page }) => {
    const ids = await toolbar(page)
      .locator('button[data-tool]')
      .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('data-tool')));
    expect(ids).toEqual(expect.arrayContaining(['hand', 'zoom']));
    expect((await toolbar(page).boundingBox())?.width).toBe(40);
    expect((await optionsBar(page).boundingBox())?.height).toBe(32);
    const box = await toolButton(page, 'Hand').boundingBox();
    expect([box?.width, box?.height]).toEqual([28, 28]);
    await expect(toolButton(page, 'Hand').locator('svg')).toBeVisible();
  });

  test('the eyedropper shows a monoline icon, not a letter', async ({ page }) => {
    const eyedropper = toolbar(page).locator('button[data-tool="eyedropper"]');
    await expect(eyedropper.locator('svg.toolbar__icon')).toBeVisible();
    await expect(eyedropper.locator('.toolbar__letter')).toHaveCount(0);
  });

  test('the magic wand shows a monoline icon, not a letter', async ({ page }) => {
    const wand = toolbar(page).locator('button[data-tool="magic-wand"]');
    await expect(wand.locator('svg.toolbar__icon')).toBeVisible();
    await expect(wand.locator('.toolbar__letter')).toHaveCount(0);
  });

  test('the move tool shows a monoline icon, not a letter', async ({ page }) => {
    const move = toolbar(page).locator('button[data-tool="move"]');
    await expect(move.locator('svg.toolbar__icon')).toBeVisible();
    await expect(move.locator('.toolbar__letter')).toHaveCount(0);
  });

  test('the gradient and paint bucket show monoline icons, not letters', async ({ page }) => {
    const slot = toolbar(page).locator('button[data-group="gradient"]');
    await expect(slot).toHaveAttribute('data-tool', 'gradient');
    await expect(slot.locator('svg.toolbar__icon path')).toHaveCount(1);
    await expect(slot.locator('.toolbar__letter')).toHaveCount(0);

    await page.evaluate(async () => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      registry.activateTool('paint-bucket');
    });
    await expect(slot).toHaveAttribute('data-tool', 'paint-bucket');
    await expect(slot.locator('svg.toolbar__icon path')).toHaveCount(1);
    await expect(slot.locator('.toolbar__letter')).toHaveCount(0);
  });

  test('tool letters switch tools and the latch and options bar follow', async ({ page }) => {
    // The default tool is Move.
    expect(await latched(page)).toEqual(['move']);
    await expect(toolName(page)).toHaveText('Move');

    await page.keyboard.press('h');
    expect(await latched(page)).toEqual(['hand']);
    await expect(toolName(page)).toHaveText('Hand');
    await expect(optionsBar(page)).toHaveAttribute('data-tool', 'hand');

    await page.keyboard.press('z');
    expect(await latched(page)).toEqual(['zoom']);
    await expect(toolName(page)).toHaveText('Zoom');
    // Hand and Zoom have no options: the bar shows only the tool name.
    await expect(optionsBar(page).locator('.options-bar__fields')).toHaveCount(0);
  });

  test('clicking a toolbar button activates its tool', async ({ page }) => {
    await toolButton(page, 'Zoom').click();
    expect(await latched(page)).toEqual(['zoom']);
    const activeToolId = await page.evaluate(async () => {
      const { getAppStore } = (await import('/src/state/store.ts' as string)) as StoreModule;
      return getAppStore().getState().activeToolId;
    });
    expect(activeToolId).toBe('zoom');
    await toolButton(page, 'Hand').click();
    expect(await latched(page)).toEqual(['hand']);
  });

  test('the active tool shows the orange bar on its left edge', async ({ page }) => {
    await page.keyboard.press('h');
    const shadow = await toolButton(page, 'Hand').evaluate((b) => getComputedStyle(b).boxShadow);
    expect(shadow).toContain('rgb(255, 90, 31) 2px 0px 0px 0px inset');
  });

  test('hovering a tool shows NAME (KEY) after a delay', async ({ page }) => {
    await toolButton(page, 'Zoom').hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toHaveText('ZOOM (Z)');
    const button = await toolButton(page, 'Zoom').boundingBox();
    const tip = await tooltip.boundingBox();
    expect(tip!.x).toBeGreaterThanOrEqual(button!.x + button!.width);
    await page.mouse.move(600, 400);
    await expect(tooltip).toHaveCount(0);
  });

  test('X swaps and D resets the colour swatches', async ({ page }) => {
    expect(await swatchColors(page)).toEqual({ fg: '#000000', bg: '#ffffff' });
    await page.keyboard.press('x');
    expect(await swatchColors(page)).toEqual({ fg: '#ffffff', bg: '#000000' });

    await page.evaluate(async () => {
      const colors = (await import(
        '/src/state/actions/colors.ts' as string
      )) as typeof import('../../src/state/actions/colors.ts');
      colors.setForeground('#ff5a1f');
    });
    expect(await swatchColors(page)).toEqual({ fg: '#ff5a1f', bg: '#000000' });
    await expect(page.getByTestId('swatch-fg')).toHaveCSS('background-color', 'rgb(255, 90, 31)');

    await page.keyboard.press('d');
    expect(await swatchColors(page)).toEqual({ fg: '#000000', bg: '#ffffff' });
  });

  test('the swap and reset buttons act like X and D; a cancelled picker changes nothing', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Swap colours' }).click();
    expect(await swatchColors(page)).toEqual({ fg: '#ffffff', bg: '#000000' });
    for (const slot of ['fg', 'bg']) {
      await page.getByTestId(`swatch-${slot}`).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    expect(await swatchColors(page)).toEqual({ fg: '#ffffff', bg: '#000000' });
    await page.getByRole('button', { name: 'Reset colours' }).click();
    expect(await swatchColors(page)).toEqual({ fg: '#000000', bg: '#ffffff' });
  });
});

// Hand and Zoom declare no options, and the app registry must not carry a fake tool, so the
// options bar is exercised in harness.html against a `buildRegistry` fixture registry (Brush
// with every option type, a two-tool Marquee group, Hand) on its own store.
test.describe('with fixture tools (harness)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/harness.html');
    await page.waitForFunction(() => window.__harness?.['toolbar'] !== undefined);
    await page.evaluate(() => (window.__harness?.['toolbar'] as ToolbarHarness).mount());
    await expect(toolbar(page)).toBeVisible();
  });

  const harnessState = (page: Page) =>
    page.evaluate(() => (window.__harness?.['toolbar'] as ToolbarHarness).state());

  test('renders the active tool options from its schema', async ({ page }) => {
    const bar = optionsBar(page);
    await expect(toolName(page)).toHaveText('Brush');
    await expect(bar.getByRole('spinbutton', { name: 'Size' })).toHaveValue('20');
    await expect(bar.getByRole('spinbutton', { name: 'Size' })).toHaveAttribute(
      'aria-valuetext',
      '20 px',
    );
    await expect(bar.getByRole('combobox', { name: 'Mode' })).toHaveValue('normal');
    await expect(bar.getByRole('switch', { name: 'Pressure' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(bar.getByRole('button', { name: 'Tint #808080' })).toBeVisible();
    // Labels sit left of their fields.
    const label = await bar.locator('label', { hasText: 'Mode' }).boundingBox();
    const select = await bar.getByRole('combobox', { name: 'Mode' }).boundingBox();
    expect(label!.x + label!.width).toBeLessThanOrEqual(select!.x);
  });

  test('option changes are stored per tool and survive tool switches', async ({ page }) => {
    const bar = optionsBar(page);
    const size = bar.getByRole('spinbutton', { name: 'Size' });
    await size.click();
    await size.fill('64');
    await size.press('Enter');
    await bar.getByRole('combobox', { name: 'Mode' }).selectOption('multiply');
    await bar.getByRole('switch', { name: 'Pressure' }).click();
    expect((await harnessState(page)).toolOptions['brush']).toEqual({
      size: 64,
      mode: 'multiply',
      pressure: true,
    });

    await toolButton(page, 'Rectangular Marquee').click();
    await expect(toolName(page)).toHaveText('Rectangular Marquee');
    await expect(bar.getByRole('spinbutton', { name: 'Size' })).toHaveCount(0);
    const feather = bar.getByRole('spinbutton', { name: 'Feather' });
    await expect(feather).toHaveValue('0');
    await feather.click();
    await feather.fill('12');
    await feather.press('Enter');

    await toolButton(page, 'Brush').click();
    await expect(bar.getByRole('spinbutton', { name: 'Size' })).toHaveValue('64');
    await expect(bar.getByRole('combobox', { name: 'Mode' })).toHaveValue('multiply');
    await expect(bar.getByRole('switch', { name: 'Pressure' })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    await toolButton(page, 'Rectangular Marquee').click();
    await expect(bar.getByRole('spinbutton', { name: 'Feather' })).toHaveValue('12');
  });

  test('a tool without options shows only its name', async ({ page }) => {
    await toolButton(page, 'Hand').click();
    await expect(toolName(page)).toHaveText('Hand');
    await expect(optionsBar(page).locator('.options-bar__fields')).toHaveCount(0);
  });

  test('a tool group shares one slot showing its active or last-used tool', async ({ page }) => {
    const ids = await toolbar(page)
      .locator('button[data-tool]')
      .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('data-tool')));
    expect(ids).toEqual(['brush', 'marquee-rect', 'hand']);

    await page.evaluate(() =>
      (window.__harness?.['toolbar'] as ToolbarHarness).activate('marquee-ellipse'),
    );
    expect(await latched(page)).toEqual(['marquee-ellipse']);
    await expect(toolButton(page, 'Elliptical Marquee')).toBeVisible();

    // Another tool active: the group slot keeps showing the last-used member.
    await toolButton(page, 'Brush').click();
    const slot = toolbar(page).locator('button[data-group="marquee"]');
    await expect(slot).toHaveAttribute('data-tool', 'marquee-ellipse');
    await slot.click();
    expect((await harnessState(page)).activeToolId).toBe('marquee-ellipse');
  });

  test('tools without an icon show their first letter in mono', async ({ page }) => {
    const brush = toolButton(page, 'Brush');
    await expect(brush.locator('.toolbar__letter')).toHaveText('B');
    await expect(brush.locator('.toolbar__letter')).toHaveCSS('font-family', /JetBrains Mono/);
    await expect(toolButton(page, 'Hand').locator('svg')).toBeVisible();
  });
});
