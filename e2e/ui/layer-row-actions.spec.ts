import { expect, test, type Page } from '@playwright/test';

type Documents = typeof import('../../src/state/actions/documents.ts');
type Store = typeof import('../../src/state/store.ts');
type UI = typeof import('../../src/state/actions/ui.ts');

test.use({ viewport: { width: 1280, height: 800 } });

const panel = (page: Page) => page.locator('[data-slot="layers"]');
const row = (page: Page, name: string) =>
  panel(page)
    .getByRole('option')
    .filter({ has: page.getByText(name, { exact: true }) });
const action = (page: Page, name: string, label: string) =>
  row(page, name).getByRole('button', { name: label, exact: true });

async function historyAndSelection(page: Page) {
  return page.evaluate(async () => {
    const { getAppStore } = (await import('/src/state/store.ts' as string)) as Store;
    const state = getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return { selected: entry.doc.selectedLayerIds, undo: entry.history.undoLabels() };
  });
}

async function addLayer(page: Page) {
  await panel(page).getByRole('button', { name: 'New layer', exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const { newDocument } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as Documents;
    newDocument({ name: 'Row actions', width: 64, height: 64, background: 'white' });
  });
  await expect(row(page, 'Background')).toBeVisible();
});

test('row commands act on the clicked layer and are each one undo step', async ({
  page,
}, testInfo) => {
  await addLayer(page);
  const before = await historyAndSelection(page);

  const layer = row(page, 'Background');
  const name = layer.locator('.layer-row__name');
  const controls = layer.locator('.layer-row__actions');
  await expect(controls).toHaveCSS('opacity', '0');
  const nameBounds = await name.boundingBox();
  await layer.hover();
  await expect(controls).toHaveCSS('opacity', '1');
  expect(await name.boundingBox()).toEqual(nameBounds);
  await action(page, 'Background', 'Duplicate Background').click();
  await expect(row(page, 'Background copy')).toBeVisible();
  expect((await historyAndSelection(page)).undo).toEqual([...before.undo, 'Duplicate Layers']);
  await page.keyboard.press('Control+z');
  await expect(row(page, 'Background copy')).toHaveCount(0);
  expect(await historyAndSelection(page)).toEqual(before);

  // The action can be reached from the list by keyboard, even while the pointer is elsewhere.
  await page.mouse.move(0, 0);
  await panel(page).getByRole('listbox', { name: 'Layer list' }).focus();
  await page.keyboard.press('Tab');
  await expect(action(page, 'Layer 1', 'Delete Layer 1')).toBeFocused();
  await expect(row(page, 'Layer 1').locator('.layer-row__actions')).toHaveCSS('opacity', '1');
  await action(page, 'Background', 'Create group around Background').focus();
  await page.keyboard.press('Enter');
  await expect(row(page, 'Group 1')).toBeVisible();
  expect((await historyAndSelection(page)).undo).toEqual([...before.undo, 'Group Layers']);

  for (const theme of ['carbon', 'lab'] as const) {
    await page.evaluate(async (value) => {
      const { setTheme } = (await import('/src/state/actions/ui.ts' as string)) as UI;
      setTheme(value);
    }, theme);
    await page.mouse.move(0, 0);
    await panel(page).getByRole('listbox', { name: 'Layer list' }).focus();
    await row(page, 'Group 1').hover();
    await expect(row(page, 'Group 1').locator('.layer-row__actions')).toHaveCSS('opacity', '1');
    const path = testInfo.outputPath(`layer-row-actions-${theme}.png`);
    await panel(page).screenshot({ path });
    await testInfo.attach(`Layer row actions - ${theme}`, { path, contentType: 'image/png' });
  }

  await action(page, 'Group 1', 'Disband Group 1').click();
  await expect(row(page, 'Group 1')).toHaveCount(0);
  await expect(row(page, 'Background')).toBeVisible();
  expect((await historyAndSelection(page)).undo).toEqual([
    ...before.undo,
    'Group Layers',
    'Ungroup Layers',
  ]);
  await page.keyboard.press('Control+z');
  await expect(row(page, 'Group 1')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(row(page, 'Group 1')).toHaveCount(0);

  await row(page, 'Background').hover();
  await action(page, 'Background', 'Delete Background').click();
  await expect(row(page, 'Background')).toHaveCount(0);
  await expect(row(page, 'Layer 1')).toBeVisible();
  expect((await historyAndSelection(page)).undo).toEqual([...before.undo, 'Delete Layers']);
  await page.keyboard.press('Control+z');
  await expect(row(page, 'Background')).toBeVisible();
  expect(await historyAndSelection(page)).toEqual(before);
});

test('unavailable row actions do not expose controls', async ({ page }) => {
  await row(page, 'Background').hover();
  await expect(action(page, 'Background', 'Delete Background')).toHaveCount(0);
  await expect(action(page, 'Background', 'Duplicate Background')).toBeEnabled();
  await addLayer(page);

  const background = row(page, 'Background');
  await background.hover();
  await background.getByRole('button', { name: 'Lock layer', exact: true }).click();
  await expect(background.locator('.layer-row__actions button')).toHaveCount(0);

  await background.getByRole('button', { name: 'Unlock layer', exact: true }).click();
  await expect(action(page, 'Background', 'Delete Background')).toBeEnabled();
});
