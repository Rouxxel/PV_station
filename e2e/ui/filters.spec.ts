import { expect, test, type Page } from '@playwright/test';
import type { AppStore } from '../../src/state/store.ts';

type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type SelectionModule = typeof import('../../src/state/actions/selection.ts');
type SelectionCore = typeof import('../../src/core/selection/selection.ts');

async function openFixture(page: Page) {
  await page.addInitScript(() => {
    Math.random = () => 42 / 0x100000000;
  });
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const [{ newDocumentFromPixels }, { setSelection }, { selectionFromAlpha }] =
      (await Promise.all([
        import('/src/state/actions/documents.ts' as string),
        import('/src/state/actions/selection.ts' as string),
        import('/src/core/selection/selection.ts' as string),
      ])) as [DocumentsModule, SelectionModule, SelectionCore];
    const pixels = new Uint8ClampedArray(48);
    for (let i = 0; i < 12; i++) {
      const value = i % 4 === 1 ? 90 : 150;
      pixels.set([value, value, value, 160 + i], i * 4);
    }
    newDocumentFromPixels({ name: 'Filters', width: 4, height: 3, pixels, ppi: 72 });
    setSelection(
      selectionFromAlpha(4, 3, new Uint8Array([0, 0, 0, 0, 0, 128, 255, 0, 0, 0, 0, 0])),
    );
  });
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const { __pvStore: store } = window as unknown as { __pvStore: AppStore };
    const state = store.getState();
    const { doc, history } = state.documents[state.activeDocumentId!]!;
    const active = doc.layers.find((layer) => layer.id === doc.activeLayerId)!;
    if (active.kind !== 'pixel') throw new Error('Invalid filter fixture');
    return {
      pixels: Array.from(state.bufferStore.get(active.buffer)!),
      count: history.undoCount,
      label: history.undoLabel,
    };
  });
}

async function openFilter(page: Page, name: 'Sharpen' | 'Grain') {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Filter', exact: true }).click();
  const item = page.getByRole('menu').getByRole('menuitem', { name: name + '…' });
  await expect(item).toBeEnabled();
  await item.click();
  return page.getByRole('dialog', { name });
}

for (const name of ['Sharpen', 'Grain'] as const) {
  test(name + ' changes only the selection and undoes and redoes in one step', async ({ page }) => {
    await openFixture(page);
    const before = await snapshot(page);
    const dialog = await openFilter(page, name);
    await expect(dialog).toBeVisible();
    const amount = dialog.getByRole('spinbutton', { name: 'Amount' });
    await expect(amount).toHaveValue(name === 'Sharpen' ? '100' : '25');
    await amount.fill('100');
    await dialog
      .getByRole('spinbutton', { name: name === 'Sharpen' ? 'Radius' : 'Size' })
      .fill('2');
    if (name === 'Sharpen') await dialog.getByRole('spinbutton', { name: 'Threshold' }).fill('0');
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toHaveCount(0);
    const after = await snapshot(page);
    expect(after.count).toBe(before.count + 1);
    expect(after.label).toBe(name);
    expect(after.pixels.slice(0, 20)).toEqual(before.pixels.slice(0, 20));
    expect(after.pixels.slice(28)).toEqual(before.pixels.slice(28));
    expect(after.pixels.slice(20, 28)).not.toEqual(before.pixels.slice(20, 28));
    expect(after.pixels.filter((_, i) => i % 4 === 3)).toEqual(
      before.pixels.filter((_, i) => i % 4 === 3),
    );
    await page.keyboard.press('Control+z');
    expect(await snapshot(page)).toEqual(before);
    await page.keyboard.press('Control+Shift+z');
    expect(await snapshot(page)).toEqual(after);
  });
}

test('Escape cancels an in-flight filter and worker errors can be retried', async ({ page }) => {
  await openFixture(page);
  const before = await snapshot(page);
  const workerUrl = /\/src\/state\/filter\.worker\.ts/;
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(workerUrl, async (route) => {
    await waiting;
    await route.abort().catch(() => {});
  });

  try {
    const sharpen = await openFilter(page, 'Sharpen');
    await sharpen.getByRole('button', { name: 'Apply' }).click();
    await expect(sharpen.getByRole('status')).toHaveText('Applying…');
    await page.keyboard.press('Escape');
    await expect(sharpen).toHaveCount(0);
    expect(await snapshot(page)).toEqual(before);
  } finally {
    release();
  }

  const grain = await openFilter(page, 'Grain');
  await grain.getByRole('button', { name: 'Apply' }).click();
  await expect(grain.getByRole('alert')).toHaveText('Filter failed. Try again.');
  expect(await snapshot(page)).toEqual(before);
  await page.unroute(workerUrl);
  await grain.getByRole('button', { name: 'Apply' }).click();
  await expect(grain).toHaveCount(0);
  expect((await snapshot(page)).label).toBe('Grain');
});
