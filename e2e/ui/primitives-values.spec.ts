import { expect, test, type Locator, type Page } from '@playwright/test';

const THEMES = ['carbon', 'lab'] as const;

test.use({ viewport: { width: 1600, height: 1000 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/gallery.html');
  await expect(page.getByTestId('gallery-carbon')).toBeVisible();
  await expect(page.getByTestId('gallery-lab')).toBeVisible();
});

/** Resolves a theme token (e.g. `--text-3`) on the given theme panel to `rgb(r, g, b)`. */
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

/** The gallery caption under a live control counts its `onCommit` calls. */
function commits(page: Page, testId: string) {
  return page.getByTestId(testId).locator('xpath=ancestor::figure[1]').locator('figcaption');
}

async function centre(locator: Locator) {
  // The gallery scrolls inside #gallery-root: bring the control on screen before pointer input.
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('element has no layout box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

/** Presses at the element centre, moves by (dx, dy) in several pointer moves, releases. */
async function drag(page: Page, locator: Locator, dx: number, dy: number) {
  const { x, y } = await centre(locator);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

test.describe('knob', () => {
  test('vertical drag: 10px up = +10 steps, Shift = +1 step, one commit per drag', async ({
    page,
  }) => {
    const knob = page.getByTestId('live-knob-carbon');
    const dial = knob.getByRole('slider');
    await expect(dial).toHaveAccessibleName('HUE');
    await expect(dial).toHaveAttribute('aria-valuenow', '0');

    await drag(page, dial, 0, -10);
    await expect(dial).toHaveAttribute('aria-valuenow', '10');
    await expect(dial).toHaveAttribute('aria-valuetext', '+10 °');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 001');
    // The editable readout below the knob follows the value.
    await expect(knob.getByRole('spinbutton')).toHaveValue('+10');
    // Rotation follows the value: −135° + 270° × (190 / 360).
    await expect(knob.locator('.knob__rotor')).toHaveAttribute('style', /rotate\(7\.5deg\)/);

    await page.keyboard.down('Shift');
    await drag(page, dial, 0, -10);
    await page.keyboard.up('Shift');
    await expect(dial).toHaveAttribute('aria-valuenow', '11');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 002');

    // Dragging down lowers the value; still one commit for the whole gesture.
    await drag(page, dial, 0, 25);
    await expect(dial).toHaveAttribute('aria-valuenow', '-14');
    await expect(dial).toHaveAttribute('aria-valuetext', '\u221214 °');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 003');
  });

  test('double-click and Alt-click reset to the default', async ({ page }) => {
    const dial = page.getByTestId('live-knob-carbon').getByRole('slider');
    await drag(page, dial, 0, -30);
    await expect(dial).toHaveAttribute('aria-valuenow', '30');

    await dial.dblclick();
    await expect(dial).toHaveAttribute('aria-valuenow', '0');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 002');

    await drag(page, dial, 0, -5);
    await expect(dial).toHaveAttribute('aria-valuenow', '5');
    await dial.click({ modifiers: ['Alt'] });
    await expect(dial).toHaveAttribute('aria-valuenow', '0');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 004');
  });

  test('wheel moves one detent per notch', async ({ page }) => {
    const dial = page.getByTestId('live-knob-carbon').getByRole('slider');
    const { x, y } = await centre(dial);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -100);
    await expect(dial).toHaveAttribute('aria-valuenow', '1');
    await page.mouse.wheel(0, -100);
    await expect(dial).toHaveAttribute('aria-valuenow', '2');
    await page.mouse.wheel(0, 100);
    await expect(dial).toHaveAttribute('aria-valuenow', '1');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 003');
  });

  test('arrow keys step ±1, Shift ±10, and cyclic knobs wrap', async ({ page }) => {
    const dial = page.getByTestId('live-knob-carbon').getByRole('slider');
    await dial.focus();
    await page.keyboard.press('ArrowUp');
    await expect(dial).toHaveAttribute('aria-valuenow', '1');
    await page.keyboard.press('Shift+ArrowUp');
    await expect(dial).toHaveAttribute('aria-valuenow', '11');
    await page.keyboard.press('ArrowDown');
    await expect(dial).toHaveAttribute('aria-valuenow', '10');
    await expect(commits(page, 'live-knob-carbon')).toHaveText('COMMITS 003');

    // Hue is cyclic: stepping below −180 wraps round to the top of the range.
    await page.keyboard.press('Home');
    await expect(dial).toHaveAttribute('aria-valuenow', '-180');
    await page.keyboard.press('ArrowDown');
    await expect(dial).toHaveAttribute('aria-valuenow', '179');

    // Non-cyclic knobs clamp at the end of the range.
    const angle = page.getByTestId('live-knob-compact-carbon').getByRole('slider');
    await angle.focus();
    for (let i = 0; i < 10; i += 1) await page.keyboard.press('Shift+ArrowUp');
    await expect(angle).toHaveAttribute('aria-valuenow', '90');
  });

  test('geometry: 28px and 20px caps, 11-tick ring, 2×8 orange index line', async ({ page }) => {
    for (const theme of THEMES) {
      const panel = page.getByTestId(`gallery-${theme}`);
      const accent = await tokenRgb(page, theme, '--accent-signal');
      const cap = await panel
        .locator('.knob[data-size="default"] .knob__cap')
        .first()
        .boundingBox();
      expect(cap?.width).toBe(28);
      expect(cap?.height).toBe(28);
      const compact = await panel
        .locator('.knob[data-size="compact"] .knob__cap')
        .first()
        .boundingBox();
      expect(compact?.width).toBe(20);
      await expect(panel.locator('.knob').first().locator('.knob__tick')).toHaveCount(11);
      const index = await panel
        .locator('.knob__rotor')
        .first()
        .evaluate((element) => {
          const style = getComputedStyle(element, '::after');
          return { width: style.width, height: style.height, color: style.backgroundColor };
        });
      expect(index).toEqual({ width: '2px', height: '8px', color: accent });
    }
  });

  test('disabled knobs are not focusable or draggable', async ({ page }) => {
    const disabled = page.locator('[data-testid="gallery-carbon"] .knob[data-disabled]');
    const dial = disabled.getByRole('slider');
    await expect(dial).toHaveAttribute('aria-disabled', 'true');
    await expect(dial).toHaveAttribute('tabindex', '-1');
    await drag(page, dial, 0, -10);
    await expect(dial).toHaveAttribute('aria-valuenow', '120');
  });
});

test.describe('numeric field', () => {
  test('typed values clamp to the range on Enter; Esc reverts', async ({ page }) => {
    const input = page.getByTestId('live-field-carbon').getByRole('spinbutton');
    await expect(input).toHaveAccessibleName('OPACITY');
    await expect(input).toHaveValue('50');

    await input.click();
    // Focus selects the contents, so typing replaces the value.
    await page.keyboard.type('500');
    await expect(input).toHaveValue('500');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('100');
    await expect(input).toHaveAttribute('aria-valuenow', '100');
    await expect(input).toHaveAttribute('aria-valuetext', '100 %');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 001');

    await page.keyboard.type('\u221220');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('0');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 002');

    await page.keyboard.type('42');
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue('0');
    await expect(input).toHaveAttribute('aria-valuenow', '0');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 002');

    // Leaving the field commits a typed value too.
    await page.keyboard.type('33');
    await input.blur();
    await expect(input).toHaveValue('33');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 003');
  });

  test('typing straight after Enter or Esc replaces the value, even when frames stall', async ({
    page,
  }) => {
    // A busy machine can delay animation frames past the next keystroke. Hold every frame
    // callback so selecting the committed value cannot depend on one.
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    const input = page.getByTestId('live-field-carbon').getByRole('spinbutton');
    await input.click();
    await page.keyboard.type('500');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('100');
    await expect(input).toHaveJSProperty('selectionStart', 0);
    await expect(input).toHaveJSProperty('selectionEnd', 3);

    await page.keyboard.type('−20');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('0');

    await page.keyboard.type('42');
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue('0');
    await page.keyboard.type('33');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('33');

    await page.keyboard.press('ArrowUp');
    await page.keyboard.type('7');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('7');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 005');
  });

  test('arrows step ±step and Shift ±10 steps', async ({ page }) => {
    const input = page.getByTestId('live-field-carbon').getByRole('spinbutton');
    await input.focus();
    await page.keyboard.press('ArrowUp');
    await expect(input).toHaveValue('51');
    await page.keyboard.press('Shift+ArrowUp');
    await expect(input).toHaveValue('61');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(input).toHaveValue('50');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 004');
  });

  test('dragging the label scrubs the value', async ({ page }) => {
    const field = page.getByTestId('live-field-carbon');
    const label = field.locator('.numfield__label');
    const input = field.getByRole('spinbutton');
    await expect(label).toHaveCSS('cursor', 'ew-resize');

    await drag(page, label, 10, 0);
    await expect(input).toHaveAttribute('aria-valuenow', '60');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 001');
    // A scrub does not drop the caret into the field.
    await expect(input).not.toBeFocused();

    await page.keyboard.down('Shift');
    await drag(page, label, -10, 0);
    await page.keyboard.up('Shift');
    await expect(input).toHaveAttribute('aria-valuenow', '59');

    // Scrubbing clamps at the end of the range.
    await drag(page, label, 200, 0);
    await expect(input).toHaveValue('100');
    await expect(commits(page, 'live-field-carbon')).toHaveText('COMMITS 003');
  });

  test('recessed 22px, right-aligned tabular mono, unit in --text-3, U+2212 minus', async ({
    page,
  }) => {
    for (const theme of THEMES) {
      const panel = page.getByTestId(`gallery-${theme}`);
      const field = page.getByTestId(`live-field-${theme}`);
      const box = await field.locator('.numfield__box').boundingBox();
      expect(box?.height).toBe(22);
      await expect(field.locator('.numfield__box')).toHaveCSS(
        'background-color',
        await tokenRgb(page, theme, '--surface-recessed'),
      );
      const input = field.getByRole('spinbutton');
      await expect(input).toHaveCSS('text-align', 'right');
      await expect(input).toHaveCSS('font-family', /JetBrains Mono/);
      await expect(input).toHaveCSS('font-variant-numeric', /tabular-nums/);
      await expect(field.locator('.numfield__unit')).toHaveCSS(
        'color',
        await tokenRgb(page, theme, '--text-3'),
      );
      // Signed and fixed-decimal specimens.
      await expect(panel.getByRole('spinbutton', { name: 'EXPOSURE' }).first()).toHaveValue(
        '+1.50',
      );
      await expect(panel.getByRole('spinbutton', { name: 'OFFSET' })).toHaveValue('\u22124');
    }
  });

  test('focus draws a 1px orange outline and selects the contents', async ({ page }) => {
    const field = page.getByTestId('live-field-lab');
    const input = field.getByRole('spinbutton');
    await input.click();
    await expect(field.locator('.numfield__box')).toHaveCSS('outline-style', 'solid');
    await expect(field.locator('.numfield__box')).toHaveCSS(
      'outline-color',
      await tokenRgb(page, 'lab', '--accent-signal'),
    );
    const selected = await input.evaluate(
      (element: HTMLInputElement) =>
        element.selectionStart === 0 && element.selectionEnd === element.value.length,
    );
    expect(selected).toBe(true);
  });
});

test.describe('fader', () => {
  test('keyboard steps ±step, Shift ±10, Home/End', async ({ page }) => {
    const slider = page.getByTestId('live-fader-carbon').getByRole('slider');
    await expect(slider).toHaveAccessibleName('FLOW');
    await expect(slider).toHaveAttribute('aria-orientation', 'horizontal');
    await slider.focus();
    await page.keyboard.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '51');
    await page.keyboard.press('Shift+ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '61');
    await page.keyboard.press('ArrowLeft');
    await expect(slider).toHaveAttribute('aria-valuenow', '60');
    await expect(slider).toHaveAttribute('aria-valuetext', '60 %');
    await page.keyboard.press('End');
    await expect(slider).toHaveAttribute('aria-valuenow', '100');
    await page.keyboard.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '100');
    await page.keyboard.press('Home');
    await expect(slider).toHaveAttribute('aria-valuenow', '0');
    await expect(commits(page, 'live-fader-carbon')).toHaveText('COMMITS 005');
  });

  test('dragging the cap follows the pointer with one commit per drag', async ({ page }) => {
    const fader = page.getByTestId('live-fader-carbon');
    const slider = fader.getByRole('slider');
    const cap = fader.locator('.fader__cap');
    const { box } = await centre(slider);
    const start = await centre(cap);

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // Pressed while dragging: 1px travel, drop shadow removed.
    await page.mouse.move(start.x + 11, start.y, { steps: 3 });
    await expect(slider).toHaveAttribute('aria-valuenow', '60');
    await expect(slider).toHaveAttribute('data-dragging', '');
    await page.mouse.move(box.x + box.width + 40, start.y, { steps: 5 });
    await expect(slider).toHaveAttribute('aria-valuenow', '100');
    await page.mouse.up();
    await expect(commits(page, 'live-fader-carbon')).toHaveText('COMMITS 001');
    await expect(fader.getByRole('spinbutton')).toHaveValue('100');

    // A press on the groove jumps the cap there.
    await page.mouse.click(box.x + 5, start.y);
    await expect(slider).toHaveAttribute('aria-valuenow', '0');
    await expect(commits(page, 'live-fader-carbon')).toHaveText('COMMITS 002');

    // Double-click resets to the default (100).
    await slider.dblclick({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect(slider).toHaveAttribute('aria-valuenow', '100');
  });

  test('vertical fader: up raises the value', async ({ page }) => {
    const fader = page.getByTestId('live-vfader-carbon');
    const slider = fader.getByRole('slider');
    await expect(slider).toHaveAttribute('aria-orientation', 'vertical');
    const { box } = await centre(slider);
    await drag(page, fader.locator('.fader__cap'), 0, -box.height);
    await expect(slider).toHaveAttribute('aria-valuenow', '100');
    await expect(commits(page, 'live-vfader-carbon')).toHaveText('COMMITS 001');
    await slider.focus();
    await page.keyboard.press('ArrowDown');
    await expect(slider).toHaveAttribute('aria-valuenow', '99');
  });

  test('geometry: 2px groove, 16×10 cap, ticks every 10%, --text-3 fill', async ({ page }) => {
    for (const theme of THEMES) {
      const horizontal = page.getByTestId(`live-fader-${theme}`);
      const groove = await horizontal.locator('.fader__groove').boundingBox();
      expect(groove?.height).toBe(2);
      const cap = await horizontal.locator('.fader__cap').boundingBox();
      expect(cap?.width).toBe(10);
      expect(cap?.height).toBe(16);
      await expect(horizontal.locator('.fader__tick')).toHaveCount(11);
      await expect(horizontal.locator('.fader__fill')).toHaveCSS(
        'background-color',
        await tokenRgb(page, theme, '--text-3'),
      );
      const line = await horizontal
        .locator('.fader__cap')
        .evaluate((element) => getComputedStyle(element, '::after').backgroundColor);
      expect(line).toBe(await tokenRgb(page, theme, '--accent-signal'));

      const vertical = page.getByTestId(`live-vfader-${theme}`);
      const vgroove = await vertical.locator('.fader__groove').boundingBox();
      expect(vgroove?.width).toBe(2);
      const vcap = await vertical.locator('.fader__cap').boundingBox();
      expect(vcap?.width).toBe(16);
      expect(vcap?.height).toBe(10);
    }
  });
});
