import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 } });

const frameTimeBase = { numerator: 1, denominator: 30 };
const workspace = (page: Page) => page.getByRole('group', { name: 'Workspace', exact: true });
const timeline = (page: Page) => page.getByRole('region', { name: 'Timeline', exact: true });

async function openNewDialog(page: Page) {
  await page.keyboard.press('Control+n');
  const dialog = page.getByRole('dialog', { name: 'New Document' });
  await expect(dialog).toBeVisible();
  return dialog;
}

function snapshot(page: Page, includePixels = false) {
  return page.evaluate(async (includePixels) => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const state = getAppStore().getState();
    const { doc, dirty, history } = state.documents[state.activeDocumentId!]!;
    return {
      doc,
      pixels: includePixels
        ? Array.from(state.bufferStore, ([id, data]) => [id, Array.from(data)])
        : null,
      order: state.documentOrder,
      activeId: state.activeDocumentId,
      dirty,
      undoCount: history.undoCount,
      undoLabel: history.undoLabel,
      redoCount: history.redoCount,
    };
  }, includePixels);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
});

const presets = [
  { width: 1920, height: 1080, aspectRatio: '16:9', default: true },
  { width: 3840, height: 2160, aspectRatio: '16:9' },
  { width: 1080, height: 1920, aspectRatio: '9:16' },
  { width: 2160, height: 3840, aspectRatio: '9:16' },
  { width: 1080, height: 1080, aspectRatio: '1:1' },
  { width: 2160, height: 2160, aspectRatio: '1:1' },
];

for (const preset of presets) {
  const { width, height, aspectRatio } = preset;
  const size = width + ' \u00d7 ' + height;
  test('creates a 30 fps video canvas at ' + size, async ({ page }) => {
    const dialog = await openNewDialog(page);
    const startIn = dialog.getByRole('group', { name: 'Start in' });
    await expect(startIn.getByRole('button', { name: 'Photo' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await startIn.getByRole('button', { name: 'Video' }).press('Space');

    const group = dialog.getByRole('group', { name: 'Preset' });
    await expect(group.getByRole('button')).toHaveCount(6);
    const option = group.getByRole('button', {
      name: size + ' (' + aspectRatio + ')',
      exact: true,
    });
    if (preset.default) {
      await expect(option).toHaveAttribute('aria-pressed', 'true');
    } else {
      await option.click();
      await expect(option).toHaveAttribute('aria-pressed', 'true');
    }
    await expect(dialog.getByText('30 fps', { exact: true })).toBeVisible();
    await dialog.getByLabel('Name', { exact: true }).fill('Video project');
    await dialog.getByRole('button', { name: 'Create' }).click();

    await expect(workspace(page).getByRole('button', { name: 'Video' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(timeline(page)).toContainText('30 fps');
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(1);
    await expect(page.getByRole('tab', { name: 'Video project', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    const created = await snapshot(page);
    expect(created).toMatchObject({
      doc: {
        name: 'Video project',
        width,
        height,
        timeline: { frameTimeBase, sources: [], tracks: [] },
      },
      activeId: created.doc.id,
      order: [created.doc.id],
      undoCount: 0,
      dirty: false,
    });

    await workspace(page).getByRole('button', { name: 'Photo' }).click();
    await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeVisible();
    expect(await snapshot(page)).toEqual(created);
  });
}

test('preserves custom photo dimensions, PPI and background in the same dialog', async ({
  page,
}) => {
  const dialog = await openNewDialog(page);
  await dialog.getByLabel('Name', { exact: true }).fill('Custom photo');
  await dialog.getByLabel('Width', { exact: true }).fill('7');
  await dialog.getByLabel('Height', { exact: true }).fill('3');
  await dialog.getByRole('spinbutton', { name: 'PPI' }).fill('144');
  await dialog.getByRole('button', { name: 'Black' }).click();

  const startIn = dialog.getByRole('group', { name: 'Start in' });
  await startIn.getByRole('button', { name: 'Video' }).click();
  await startIn.getByRole('button', { name: 'Photo' }).click();
  await expect(dialog.getByLabel('Width', { exact: true })).toHaveValue('7');
  await dialog.getByLabel('Height', { exact: true }).press('Enter');
  await expect(dialog).toBeHidden();

  await expect(workspace(page).getByRole('button', { name: 'Photo' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const created = await snapshot(page, true);
  expect(created.doc).toMatchObject({ name: 'Custom photo', width: 7, height: 3, ppi: 144 });
  expect(created.doc).not.toHaveProperty('timeline');
  const layer = created.doc.layers[0];
  if (layer?.kind !== 'pixel') throw new Error('Expected a photo background layer');
  expect(created.pixels).toEqual([
    [layer.buffer, Array.from({ length: 21 }, () => [0, 0, 0, 255]).flat()],
  ]);
});

test('enables an empty timeline on the existing photo tab and supports undo and redo', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { newDocumentFromPixels } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    newDocumentFromPixels({
      name: 'Existing photo',
      width: 7,
      height: 3,
      pixels: Uint8ClampedArray.from({ length: 7 * 3 * 4 }, (_, index) => index * 3),
    });
  });

  const before = await snapshot(page, true);
  const tab = page.getByRole('tab', { name: /^Existing photo/ });
  await workspace(page).getByRole('button', { name: 'Video' }).click();
  const enable = timeline(page).getByRole('button', { name: 'Enable Timeline' });
  await expect(enable).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(await snapshot(page, true)).toEqual(before);

  await enable.press('Enter');
  await expect(enable).toBeHidden();
  await expect(timeline(page)).toContainText('30 fps');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(tab).toHaveAccessibleName('Existing photo*');
  const enabled = {
    ...before,
    doc: { ...before.doc, timeline: { frameTimeBase, sources: [], tracks: [] } },
    dirty: true,
    undoCount: 1,
    undoLabel: 'Enable Timeline',
  };
  expect(await snapshot(page, true)).toEqual(enabled);

  await page.keyboard.press('Control+z');
  await expect(enable).toBeVisible();
  expect(await snapshot(page, true)).toEqual({ ...before, dirty: true, redoCount: 1 });

  await page.keyboard.press('Control+Shift+z');
  await expect(enable).toBeHidden();
  expect(await snapshot(page, true)).toEqual(enabled);

  await workspace(page).getByRole('button', { name: 'Photo' }).click();
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeVisible();
  expect(await snapshot(page, true)).toEqual(enabled);
});
