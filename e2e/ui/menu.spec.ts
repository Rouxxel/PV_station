import { expect, test, type Page } from '@playwright/test';

// Shape of the dev-only hooks installed by src/main.tsx.
interface PvWindow {
  __pvStore: {
    getState(): {
      activeDocumentId: string | null;
      documents: Record<string, { doc: { name: string } }>;
      ui: { theme: string; panels: Record<string, boolean> };
    };
  };
  __pvActions: {
    newDocument(params: { width: number; height: number; background: string }): string;
    commit(command: {
      label: string;
      apply(doc: { name: string }): { name: string };
      revert(doc: { name: string }): { name: string };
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

async function activeName(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const state = (window as unknown as PvWindow).__pvStore.getState();
    return state.activeDocumentId === null
      ? undefined
      : state.documents[state.activeDocumentId]?.doc.name;
  });
}

/** Opens a document and commits one undoable rename to it. */
async function docWithOneEdit(page: Page) {
  await page.evaluate(() => {
    const { __pvActions: actions } = window as unknown as PvWindow;
    actions.newDocument({ width: 8, height: 8, background: 'white' });
    actions.commit({
      label: 'Rename',
      apply: (doc) => ({ ...doc, name: 'Edited' }),
      revert: (doc) => ({ ...doc, name: 'Untitled-1' }),
      bytes: 0,
    });
  });
  expect(await activeName(page)).toBe('Edited');
}

const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });

test('menus appear in order', async ({ page }) => {
  const names = await page
    .getByRole('menubar')
    .locator('> div > [role="menuitem"]')
    .allTextContents();
  expect(names).toEqual([
    'File',
    'Edit',
    'Image',
    'Layer',
    'Select',
    'Filter',
    'AI',
    'View',
    'Window',
  ]);
});

test('Ctrl+Z and Ctrl+Shift+Z / Ctrl+Y undo and redo', async ({ page }) => {
  await docWithOneEdit(page);
  await page.keyboard.press('Control+z');
  expect(await activeName(page)).toBe('Untitled-1');
  await page.keyboard.press('Control+Shift+z');
  expect(await activeName(page)).toBe('Edited');
  await page.keyboard.press('Control+z');
  expect(await activeName(page)).toBe('Untitled-1');
  await page.keyboard.press('Control+y');
  expect(await activeName(page)).toBe('Edited');
});

test('Edit > Undo is enabled only when there is something to undo', async ({ page }) => {
  await topMenu(page, 'Edit').click();
  const undo = page.getByRole('menuitem', { name: /^Undo/ });
  const redo = page.getByRole('menuitem', { name: /^Redo/ });
  await expect(undo).toHaveAttribute('aria-disabled', 'true');
  await expect(undo).toContainText('Ctrl+Z');
  await expect(redo).toContainText('Ctrl+Shift+Z');
  await page.keyboard.press('Escape');

  await docWithOneEdit(page);
  await topMenu(page, 'Edit').click();
  await expect(undo).not.toHaveAttribute('aria-disabled', 'true');
  await undo.click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(await activeName(page)).toBe('Untitled-1');
});

test('View > Theme switches data-theme and persists after reload', async ({ page }) => {
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'carbon');
  await topMenu(page, 'View').click();
  await page.getByRole('menuitem', { name: 'Theme' }).hover();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Carbon' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.getByRole('menuitemcheckbox', { name: 'Lab' }).click();
  await expect(html).toHaveAttribute('data-theme', 'lab');

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'lab');
  await topMenu(page, 'View').click();
  await page.getByRole('menuitem', { name: 'Theme' }).hover();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Lab' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});

test('keyboard navigation: F10/Alt, arrows, submenus, Enter and Esc', async ({ page }) => {
  await page.keyboard.press('F10');
  await expect(topMenu(page, 'File')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(topMenu(page, 'Edit')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(topMenu(page, 'Window')).toBeFocused();

  // Down opens the menu on its first row; Left/Right move to neighbouring menus.
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Properties' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Layers' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('menu', { name: 'View' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Theme' })).toBeFocused();

  // Right opens the submenu, Down moves, Enter runs and closes everything.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Carbon' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Lab' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'lab');
  await expect(page.getByRole('menu')).toHaveCount(0);

  // Esc closes an open menu back to its title, then leaves the bar.
  await page.keyboard.press('Alt');
  await expect(topMenu(page, 'File')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'File' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(topMenu(page, 'File')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(topMenu(page, 'File')).not.toBeFocused();
});

test('Window toggles flip the panel visibility flags', async ({ page }) => {
  await topMenu(page, 'Window').click();
  const layers = page.getByRole('menuitemcheckbox', { name: 'Layers' });
  await expect(layers).toHaveAttribute('aria-checked', 'true');
  await layers.click();
  const panels = await page.evaluate(
    () => (window as unknown as PvWindow).__pvStore.getState().ui.panels,
  );
  expect(panels).toMatchObject({ layers: false, properties: true });
  await topMenu(page, 'Window').click();
  await expect(layers).toHaveAttribute('aria-checked', 'false');
});

for (const menu of ['Filter', 'AI']) {
  test(`${menu} placeholder items are disabled until a later phase`, async ({ page }) => {
    await topMenu(page, menu).click();
    const list = page.getByRole('menu', { name: menu });
    const rows =
      menu === 'Filter'
        ? list.getByRole('menuitem', { name: /^Blur/ })
        : list.getByRole('menuitem');
    expect(await rows.count()).toBeGreaterThan(0);
    for (const row of await rows.all()) {
      await expect(row).toHaveAttribute('aria-disabled', 'true');
      await expect(row).toContainText('COMING IN A LATER PHASE');
    }
    // Clicking a disabled item keeps the menu open and runs nothing.
    await rows.first().click({ force: true });
    await expect(page.getByRole('menu', { name: menu })).toBeVisible();
  });
}
