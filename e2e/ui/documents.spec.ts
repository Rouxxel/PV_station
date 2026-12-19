import { expect, test, type Page } from '@playwright/test';

// Shape of the dev-only hooks installed by src/main.tsx.
interface PvWindow {
  __pvStore: {
    getState(): {
      activeDocumentId: string | null;
      documentOrder: string[];
      documents: Record<string, { doc: { name: string; width: number; height: number } }>;
    };
  };
  __pvActions: {
    commit(command: {
      label: string;
      apply(doc: unknown): unknown;
      revert(doc: unknown): unknown;
      bytes: number;
    }): boolean;
  };
}

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
});

const tabsStrip = (page: Page) => page.locator('[data-slot="tabs"]');
const tabs = (page: Page) => page.getByRole('tab');
const dialog = (page: Page) => page.getByRole('dialog');
const field = (page: Page, label: string) => dialog(page).getByLabel(label, { exact: true });
const createButton = (page: Page) => dialog(page).getByRole('button', { name: 'Create' });

async function openNewDialog(page: Page) {
  await page.locator('body').click({ position: { x: 600, y: 400 } });
  await page.keyboard.press('Control+N');
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('heading')).toHaveText('New Document');
}

async function createViaDialog(page: Page, name: string, width: number, height: number) {
  await openNewDialog(page);
  await field(page, 'Name').fill(name);
  await field(page, 'Width').fill(String(width));
  await field(page, 'Height').fill(String(height));
  await createButton(page).click();
  await expect(dialog(page)).toHaveCount(0);
}

async function activeDoc(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as PvWindow).__pvStore.getState();
    const id = state.activeDocumentId;
    return id === null ? null : (state.documents[id]?.doc ?? null);
  });
}

/** Commits one no-op step to the active document, which marks it dirty. */
async function makeDirty(page: Page) {
  await page.evaluate(() => {
    (window as unknown as PvWindow).__pvActions.commit({
      label: 'Edit',
      apply: (doc) => doc,
      revert: (doc) => doc,
      bytes: 0,
    });
  });
}

test('starts empty with the plain window title', async ({ page }) => {
  await expect(tabsStrip(page)).toContainText('NO DOCUMENT');
  await expect(tabs(page)).toHaveCount(0);
  await expect(page).toHaveTitle('PV Station');
});

test('creates documents, switches tabs and tracks unsaved changes', async ({ page }) => {
  await openNewDialog(page);
  // The name defaults to the next free Untitled-N and is focused for typing.
  await expect(field(page, 'Name')).toHaveValue('Untitled-1');
  await expect(field(page, 'Name')).toBeFocused();
  await field(page, 'Name').fill('Alpha');
  await field(page, 'Width').fill('640');
  await field(page, 'Height').fill('480');
  await dialog(page).getByRole('button', { name: 'Black' }).click();
  await expect(dialog(page).getByRole('button', { name: 'Black' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  // Enter runs the primary action.
  await field(page, 'Height').press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  expect(await activeDoc(page)).toMatchObject({ name: 'Alpha', width: 640, height: 480 });

  // File > New from the menu bar opens the same dialog.
  await page.getByRole('menubar').getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.locator('[data-item-id="file.new"]').click();
  await expect(dialog(page)).toBeVisible();
  await expect(field(page, 'Name')).toHaveValue('Untitled-1');
  await field(page, 'Width').fill('320');
  await field(page, 'Height').fill('200');
  await createButton(page).click();
  await expect(dialog(page)).toHaveCount(0);

  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(page).nth(0)).toHaveAccessibleName('Alpha');
  await expect(tabs(page).nth(1)).toHaveAccessibleName('Untitled-1');
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveTitle('Untitled-1 \u2014 PV Station');

  await tabs(page).nth(0).click();
  await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'false');
  await expect(page).toHaveTitle('Alpha \u2014 PV Station');
  expect((await activeDoc(page))?.name).toBe('Alpha');

  await makeDirty(page);
  await expect(tabs(page).nth(0)).toHaveAccessibleName('Alpha*');
  await expect(tabs(page).nth(0)).toContainText('Alpha*');
  await expect(page).toHaveTitle('Alpha* \u2014 PV Station');
  await expect(tabs(page).nth(1)).toHaveAccessibleName('Untitled-1');
});

test('closing a dirty document asks first, a clean one closes at once', async ({ page }) => {
  await createViaDialog(page, 'Keep', 64, 64);
  await createViaDialog(page, 'Scratch', 32, 32);
  await makeDirty(page);
  await expect(tabs(page).nth(1)).toHaveAccessibleName('Scratch*');

  // The tab's close button on the dirty document opens the confirmation.
  await page.getByRole('button', { name: 'Close Scratch' }).click();
  await expect(dialog(page).getByRole('heading')).toHaveText('SAVE CHANGES TO "Scratch"?');
  // The document name keeps its real case on screen; only the label is uppercase.
  expect(
    await dialog(page)
      .getByRole('heading')
      .evaluate((el) => (el as HTMLElement).innerText),
  ).toBe('SAVE CHANGES TO "Scratch"?');
  const save = dialog(page).getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeEnabled();

  // Cancel keeps the document.
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(2);

  // Esc cancels too.
  await page.getByRole('button', { name: 'Close Scratch' }).click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(2);

  // Ctrl+W asks for the active document; Don't Save closes it.
  await page.keyboard.press('Control+W');
  await expect(dialog(page).getByRole('heading')).toHaveText('SAVE CHANGES TO "Scratch"?');
  await dialog(page).getByRole('button', { name: "Don't Save" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(1);
  await expect(page).toHaveTitle('Keep \u2014 PV Station');

  // A clean document closes on middle-click without asking.
  await tabs(page).nth(0).click({ button: 'middle' });
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(0);
  await expect(tabsStrip(page)).toContainText('NO DOCUMENT');
  await expect(page).toHaveTitle('PV Station');
});

test('rejects invalid sizes inline and warns about large documents', async ({ page }) => {
  await openNewDialog(page);
  const width = field(page, 'Width');
  const error = dialog(page).getByRole('alert');

  for (const bad of ['0', '16385', '12.5', 'abc']) {
    await width.fill(bad);
    await expect(error).toHaveText('INVALID WIDTH // WHOLE PX, 1\u201316384');
    await expect(width).toHaveAttribute('aria-invalid', 'true');
    await expect(createButton(page)).toBeDisabled();
  }

  await width.fill('1');
  await field(page, 'Height').fill('16385');
  await expect(error).toHaveText('INVALID HEIGHT // WHOLE PX, 1\u201316384');
  await expect(createButton(page)).toBeDisabled();
  // Enter does nothing while the primary action is disabled.
  await field(page, 'Height').press('Enter');
  await expect(dialog(page)).toBeVisible();

  await field(page, 'Height').fill('16384');
  await expect(error).toHaveCount(0);
  await expect(createButton(page)).toBeEnabled();

  await width.fill('9000');
  await field(page, 'Height').fill('100');
  await expect(dialog(page).getByRole('status')).toHaveText('LARGE DOCUMENT, MAY BE SLOW');
  await expect(createButton(page)).toBeEnabled();
  await width.fill('8192');
  await expect(dialog(page).getByRole('status')).toHaveCount(0);

  // Cancel leaves no document behind.
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(0);
});

test('the dialog traps focus and returns it to the opener', async ({ page }) => {
  await createViaDialog(page, 'Base', 16, 16);
  const tab = tabs(page).nth(0);
  await tab.focus();
  await page.keyboard.press('Control+N');
  await expect(field(page, 'Name')).toBeFocused();

  // Tab cycles inside the dialog: from Create (last) back to Name (first), and back again.
  await createButton(page).focus();
  await page.keyboard.press('Tab');
  await expect(field(page, 'Name')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(createButton(page)).toBeFocused();

  // Global shortcuts do not fire behind the dialog.
  await page.keyboard.press('Control+W');
  await expect(dialog(page).getByRole('heading')).toHaveText('New Document');

  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(tab).toBeFocused();
  await expect(tabs(page)).toHaveCount(1);
});

test('tabs size to their names between 96 and 200px, truncating only beyond that', async ({
  page,
}) => {
  await createViaDialog(page, 'Untitled-1', 16, 16);
  await createViaDialog(page, 'Untitled-2', 16, 16);
  const longName = 'L'.repeat(30) + 'o'.repeat(30);
  expect(longName).toHaveLength(60);
  await createViaDialog(page, longName, 16, 16);
  await expect(tabs(page)).toHaveCount(3);

  const measure = (name: string) =>
    page
      .locator('.doc-tab', { has: page.getByRole('tab', { name, exact: true }) })
      .evaluate((tab) => {
        const text = tab.querySelector<HTMLElement>('.doc-tab__text')!;
        return {
          width: tab.getBoundingClientRect().width,
          scrollWidth: text.scrollWidth,
          clientWidth: text.clientWidth,
        };
      });

  const short = await measure('Untitled-2');
  expect(short.scrollWidth).toBeLessThanOrEqual(short.clientWidth);
  expect(short.width).toBeGreaterThanOrEqual(96);
  expect(short.width).toBeLessThanOrEqual(200);

  const long = await measure(longName);
  expect(long.width).toBeLessThanOrEqual(200);
  expect(long.scrollWidth).toBeGreaterThan(long.clientWidth);
  await expect(page.locator('.doc-tab__text', { hasText: longName })).toHaveCSS(
    'text-overflow',
    'ellipsis',
  );
});
