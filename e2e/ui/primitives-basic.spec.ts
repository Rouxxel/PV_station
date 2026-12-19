import { expect, test, type Locator, type Page } from '@playwright/test';

const THEMES = ['carbon', 'lab'] as const;

test.use({ viewport: { width: 1280, height: 900 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/gallery.html');
  await expect(page.getByTestId('gallery-carbon')).toBeVisible();
  await expect(page.getByTestId('gallery-lab')).toBeVisible();
});

/** Resolves a theme token (e.g. `--accent-signal`) on the given theme panel to `rgb(r, g, b)`. */
async function tokenRgb(page: Page, theme: string, token: string) {
  return page.getByTestId(`gallery-${theme}`).evaluate((panel, name) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    panel.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
}

async function outline(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      focusVisible: element.matches(':focus-visible'),
      style: style.outlineStyle,
      width: style.outlineWidth,
      color: style.outlineColor,
    };
  });
}

test('pressed buttons travel down exactly 1px', async ({ page }) => {
  for (const theme of THEMES) {
    const pressed = page.getByTestId(`button-pressed-${theme}`);
    await expect(pressed).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
  }

  // A real pointer press (:active) lands on the same 1px travel.
  const live = page.getByTestId('live-button-carbon');
  await expect(live).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  const rect = await live.boundingBox();
  if (!rect) throw new Error('live button has no layout box');
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await expect(live).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
  await page.mouse.up();
  await expect(live).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
});

test('only LEDs carry blurred shadows, and never above 4px', async ({ page }) => {
  const offenders = await page.evaluate(() => {
    // Splits a computed box-shadow list on top-level commas and returns each blur radius.
    const blurs = (value: string): number[] => {
      if (!value || value === 'none') return [];
      const shadows: string[] = [];
      let depth = 0;
      let current = '';
      for (const char of value) {
        if (char === '(') depth += 1;
        if (char === ')') depth -= 1;
        if (char === ',' && depth === 0) {
          shadows.push(current);
          current = '';
        } else {
          current += char;
        }
      }
      shadows.push(current);
      return shadows.map((shadow) => {
        const lengths = shadow.replace(/\([^)]*\)/g, '').match(/-?[\d.]+px/g) ?? [];
        return lengths[2] ? parseFloat(lengths[2]) : 0;
      });
    };

    const found: string[] = [];
    const root = document.getElementById('gallery-root');
    if (!root) return ['missing #gallery-root'];
    const elements = [root, ...root.querySelectorAll('*')];
    for (const element of elements) {
      for (const pseudo of [null, '::before', '::after']) {
        const max = Math.max(0, ...blurs(getComputedStyle(element, pseudo).boxShadow));
        if (max === 0) continue;
        const isLed = pseudo === null && element.classList.contains('led');
        // Lit LED: glow up to 4px. Unlit LED: the 1px lens inset (AESTHETICS §6.1).
        const limit = isLed ? (element.hasAttribute('data-on') ? 4 : 1) : 0;
        if (max > limit) {
          found.push(
            `${element.tagName.toLowerCase()}.${element.className}${pseudo ?? ''}: ${max}px`,
          );
        }
      }
    }
    return found;
  });
  expect(offenders).toEqual([]);

  // The lit LED glow really is there (blurred, ≤4px).
  const litGlow = await page
    .locator('[data-testid="gallery-carbon"] .led[data-on]')
    .first()
    .evaluate((element) => getComputedStyle(element).boxShadow);
  expect(litGlow).toMatch(/0px 0px 4px 0px/);
});

test('buttons and switch tracks have a radius of 2px or less', async ({ page }) => {
  const radii = await page.evaluate(() =>
    [...document.querySelectorAll('.btn, .switch__track')].map((element) => {
      const style = getComputedStyle(element);
      return Math.max(
        parseFloat(style.borderTopLeftRadius),
        parseFloat(style.borderTopRightRadius),
        parseFloat(style.borderBottomLeftRadius),
        parseFloat(style.borderBottomRightRadius),
      );
    }),
  );
  expect(radii.length).toBeGreaterThan(20);
  for (const radius of radii) expect(radius).toBeLessThanOrEqual(2);
});

test('component geometry follows the spec', async ({ page }) => {
  const carbon = page.getByTestId('gallery-carbon');
  const track = await carbon.locator('.switch__track').first().boundingBox();
  expect(track?.width).toBe(28);
  expect(track?.height).toBe(14);
  const thumb = await carbon.locator('.switch__thumb').first().boundingBox();
  expect(thumb?.width).toBe(12);
  expect(thumb?.height).toBe(12);
  const tool = await carbon.locator('.btn--icon').first().boundingBox();
  expect(tool?.width).toBe(28);
  expect(tool?.height).toBe(28);
  for (const size of [4, 6, 8]) {
    const led = await carbon.locator(`.led[data-size="${size}"]`).first().boundingBox();
    expect(led?.width).toBe(size);
  }
  // On: the thumb slides 14px to the right.
  await expect(carbon.locator('.switch[aria-checked="true"] .switch__thumb').first()).toHaveCSS(
    'transform',
    'matrix(1, 0, 0, 1, 14, 0)',
  );
});

test('latched tool buttons show the orange bar on the left edge', async ({ page }) => {
  for (const theme of THEMES) {
    const accent = await tokenRgb(page, theme, '--accent-signal');
    const tool = page.locator(`[data-testid="gallery-${theme}"] .btn--icon[aria-pressed="true"]`);
    const shadow = await tool.evaluate((element) => getComputedStyle(element).boxShadow);
    expect(shadow).toContain(`${accent} 2px 0px 0px 0px inset`);
    await expect(tool).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
  }
});

test('primary buttons use the accent fill with on-accent text', async ({ page }) => {
  for (const theme of THEMES) {
    const primary = page.locator(`[data-testid="gallery-${theme}"] .btn--primary`).first();
    await expect(primary).toHaveCSS(
      'background-color',
      await tokenRgb(page, theme, '--accent-signal'),
    );
    await expect(primary).toHaveCSS('color', await tokenRgb(page, theme, '--on-accent'));
  }
});

for (const theme of THEMES) {
  test(`button activates from the keyboard with an accent focus ring (${theme})`, async ({
    page,
  }) => {
    const accent = await tokenRgb(page, theme, '--accent-signal');
    const button = page.getByTestId(`live-button-${theme}`);
    await expect(button).toHaveRole('button');
    await button.focus();
    expect(await outline(button)).toEqual({
      focusVisible: true,
      style: 'solid',
      width: '1px',
      color: accent,
    });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId(`gallery-${theme}`).getByText('PRESSES 001')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.getByTestId(`gallery-${theme}`).getByText('PRESSES 002')).toBeVisible();

    const toggle = page.getByTestId(`live-toggle-${theme}`);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  test(`switch toggles on Space with an accent focus ring (${theme})`, async ({ page }) => {
    const accent = await tokenRgb(page, theme, '--accent-signal');
    const control = page.getByTestId(`live-switch-${theme}`);
    await expect(control).toHaveRole('switch');
    await expect(control).toHaveAccessibleName('OFFLINE');
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.focus();
    expect(await outline(control)).toEqual({
      focusVisible: true,
      style: 'solid',
      width: '1px',
      color: accent,
    });
    await page.keyboard.press('Space');
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(control.locator('.switch__state')).toHaveText('ON');
    await expect(control.locator('.led')).toHaveAttribute('data-on', '');
    await page.keyboard.press('Space');
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control.locator('.switch__state')).toHaveText('OFF');
    await expect(control.locator('.led')).not.toHaveAttribute('data-on');
  });
}

test('disabled controls render unpowered and stay native-disabled', async ({ page }) => {
  const carbon = page.getByTestId('gallery-carbon');
  await expect(carbon.locator('.switch:disabled')).toHaveCount(2);
  await expect(carbon.locator('.btn:disabled')).toHaveCount(4);
  await expect(carbon.locator('.btn:disabled').first()).toHaveCSS('box-shadow', 'none');
});

test('LED blinks with steps() and holds solid under reduced motion', async ({ page }) => {
  const blinking = page.locator('[data-testid="led-blink-carbon"] .led');
  await expect(blinking).toHaveAttribute('data-blink', '');
  await expect(blinking).toHaveCSS('animation-name', 'led-blink');
  await expect(blinking).toHaveCSS('animation-timing-function', 'steps(1)');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(blinking).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.switch__thumb').first()).toHaveCSS('transition-duration', '0s');
});

test('LCD uses the display font, scanlines in carbon and plain e-ink in lab', async ({ page }) => {
  const carbon = page.getByTestId('lcd-carbon');
  const lab = page.getByTestId('lcd-lab');
  await expect(carbon.locator('.lcd__digits')).toHaveText('100.0');
  await expect(carbon).toHaveCSS('font-family', /Doto/);
  await expect(carbon).toHaveCSS('background-image', /repeating-linear-gradient/);
  await expect(carbon).toHaveCSS('border-radius', '0px');
  await expect(carbon.locator('.lcd__ghost')).toHaveText('888.8');
  await expect(lab).toHaveCSS('background-image', 'none');
  await expect(lab.locator('.lcd__ghost')).toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  await expect(lab).toHaveCSS('background-color', await tokenRgb(page, 'lab', '--lcd-bg'));
  const size = await carbon
    .locator('.lcd__value')
    .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  expect(size).toBeGreaterThanOrEqual(18);
});
