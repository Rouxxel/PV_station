import { expect, test, type Page } from '@playwright/test';

interface FrameHarness {
  native: typeof import('../../src/io/native');
  codec: typeof import('../../src/io/imageCodec');
  documents: typeof import('../../src/state/actions/documents');
  layers: typeof import('../../src/state/actions/layers');
  state: () => import('../../src/state/store').AppState;
  answer: string | null;
}

const photo = '/virtual/photograph.png';
const project = '/virtual/framed-photo.pvs';
const png = '/virtual/still.png';

test.use({ viewport: { width: 1280, height: 900 } });

const panel = (page: Page) => page.getByRole('region', { name: 'Properties' });
const field = (page: Page, name: string) =>
  panel(page).getByRole('spinbutton', { name, exact: true });
const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });

async function answer(page: Page, path: string) {
  await page.evaluate((file) => {
    (window as unknown as { frameHarness: FrameHarness }).frameHarness.answer = file;
  }, path);
}

async function shortcut(page: Page, keys: string) {
  await panel(page).locator('.dock-panel__header').click();
  await page.keyboard.press(keys);
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const { state } = (window as unknown as { frameHarness: FrameHarness }).frameHarness;
    const { activeDocumentId, documents, bufferStore } = state();
    const { doc, history } = documents[activeDocumentId!]!;
    const layer = doc.layers.find((item) => item.id === doc.activeLayerId);
    const base = doc.layers[0];
    if (layer?.kind !== 'pixel' || base?.kind !== 'pixel') throw new Error('Missing photo or base');
    return {
      docSize: [doc.width, doc.height],
      sibling: base.id,
      pixels: [...bufferStore.get(layer.buffer)!],
      bounds: [layer.offsetX, layer.offsetY, layer.width, layer.height],
      framing: layer.framing,
      undoLabels: history.undoLabels(),
    };
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async (path) => {
    const load = async <T>(url: string) => (await import(url)) as T;
    const { getAppStore } =
      await load<typeof import('../../src/state/store')>('/src/state/store.ts');
    const h: FrameHarness = {
      native: await load('/src/io/native.ts'),
      codec: await load('/src/io/imageCodec.ts'),
      documents: await load('/src/state/actions/documents.ts'),
      layers: await load('/src/state/actions/layers.ts'),
      state: () => getAppStore().getState(),
      answer: path,
    };
    (window as unknown as { frameHarness: FrameHarness }).frameHarness = h;
    h.native.setDialogResponder(() => {
      const file = h.answer;
      h.answer = null;
      return file;
    });
    const width = 180;
    const height = 100;
    const colors = [
      [224, 88, 40, 255],
      [79, 146, 54, 255],
      [42, 112, 188, 255],
      [208, 155, 40, 255],
    ];
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1);
        pixels.set(colors[index]!, (y * width + x) * 4);
      }
    }
    await h.native.writeFileAtomic(path, h.codec.encodePng(pixels, width, height));
    h.documents.newDocument({ name: 'Poster', width: 240, height: 160, background: 'transparent' });
  }, photo);
  await page.getByRole('menubar').getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.locator('[data-item-id="file.place"]').click();
  const options = page.locator('[data-slot="options"]');
  await expect(options).toHaveAttribute('data-tool', 'transform');
  await page.locator('[data-slot="canvas-surface"]').focus();
  await page.keyboard.press('Enter');
  await expect(options).toHaveAttribute('data-tool', 'move');
});

test('updates the placed photo, undoes and redoes the frame, then reopens, exports and resets', async ({
  page,
}) => {
  const original = await snapshot(page);
  expect(original.bounds).toEqual([30, 30, 180, 100]);

  await field(page, 'Crop left (px)').fill('20');
  await field(page, 'Crop bottom (px)').fill('12');
  await button(page, 'Apply Frame').press('Enter');
  await expect(button(page, 'Bake Frame')).toBeVisible();
  const first = await snapshot(page);
  expect(first.bounds).toEqual([50, 30, 160, 88]);

  await field(page, 'Crop left (px)').fill('12');
  await field(page, 'Crop top (px)').fill('16');
  await field(page, 'Pan X (px)').fill('12');
  await field(page, 'Pan Y (px)').fill('-5');
  await field(page, 'Zoom (%)').fill('135');
  await button(page, 'Apply Frame').click();
  await expect(field(page, 'Zoom (%)')).toBeEnabled();
  const second = await snapshot(page);
  expect(second.bounds).toEqual([42, 46, 168, 72]);
  expect(second.pixels).not.toEqual(first.pixels);
  expect(second.docSize).toEqual(original.docSize);
  expect(second.sibling).toBe(original.sibling);
  expect(second.undoLabels).toEqual([...original.undoLabels, 'Frame Layer', 'Frame Layer']);

  await shortcut(page, 'Control+Z');
  await expect(field(page, 'Zoom (%)')).toHaveValue('100');
  expect(await snapshot(page)).toEqual(first);
  await shortcut(page, 'Control+Shift+Z');
  await expect(field(page, 'Zoom (%)')).toHaveValue('135');
  expect(await snapshot(page)).toEqual(second);

  await answer(page, project);
  await shortcut(page, 'Control+S');
  await expect(page.locator('[data-slot="status"] [data-cell="save"]')).toHaveText('SAVED');
  await shortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await answer(page, project);
  await shortcut(page, 'Control+O');
  await expect(field(page, 'Zoom (%)')).toHaveValue('135');
  expect(await snapshot(page)).toEqual({ ...second, undoLabels: [] });

  await shortcut(page, 'Control+Shift+E');
  await answer(page, png);
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Export/ })
    .click();
  await expect
    .poll(() =>
      page.evaluate(async (path) => {
        const { native } = (window as unknown as { frameHarness: FrameHarness }).frameHarness;
        return (await native.listDir('/virtual')).includes(path.split('/').at(-1)!);
      }, png),
    )
    .toBe(true);
  const rendered = await page.evaluate(async (path) => {
    const { native, codec } = (window as unknown as { frameHarness: FrameHarness }).frameHarness;
    const { width, height, pixels } = await codec.decodeImage(await native.readFile(path));
    return { width, height, pixels: [...pixels] };
  }, png);
  const [offsetX, offsetY, width, height] = second.bounds as [number, number, number, number];
  const expected = new Uint8ClampedArray(240 * 160 * 4);
  for (let row = 0; row < height; row++) {
    expected.set(
      second.pixels.slice(row * width * 4, (row + 1) * width * 4),
      ((offsetY + row) * 240 + offsetX) * 4,
    );
  }
  expect(rendered).toEqual({ width: 240, height: 160, pixels: [...expected] });

  await button(page, 'Reset').click();
  await expect(field(page, 'Zoom (%)')).toHaveValue('100');
  const reset = await snapshot(page);
  expect(reset.bounds).toEqual(original.bounds);
  expect(reset.pixels).toEqual(original.pixels);
});

test('locks frame controls, and baking keeps the image while restoring raster editing', async ({
  page,
}) => {
  await field(page, 'Crop right (px)').fill('30');
  await button(page, 'Apply Frame').click();
  await expect(button(page, 'Bake Frame')).toBeVisible();
  const frame = await snapshot(page);

  await page.evaluate(() => {
    const { state, layers } = (window as unknown as { frameHarness: FrameHarness }).frameHarness;
    const { activeDocumentId, documents } = state();
    layers.setLocked(documents[activeDocumentId!]!.doc.activeLayerId!, true);
  });
  await expect(field(page, 'Crop left (px)')).toBeDisabled();
  await expect(button(page, 'Reset')).toBeDisabled();
  await expect(button(page, 'Bake Frame')).toBeDisabled();
  await shortcut(page, 'Control+Z');

  const canTransform = () =>
    page.evaluate(async () => {
      const path = '/src/state/actions/transform.ts';
      const { canTransform } = (await import(
        path
      )) as typeof import('../../src/state/actions/transform');
      return canTransform(
        (window as unknown as { frameHarness: FrameHarness }).frameHarness.state(),
      );
    });
  await expect.poll(canTransform).toBe(false);
  await button(page, 'Bake Frame').click();
  await expect(button(page, 'Bake Frame')).toHaveCount(0);
  const baked = await snapshot(page);
  expect(baked.pixels).toEqual(frame.pixels);
  expect(baked.bounds).toEqual(frame.bounds);
  expect(baked.framing).toBeUndefined();
  expect(baked.undoLabels).toEqual([...frame.undoLabels, 'Bake Layer Frame']);
  await expect.poll(canTransform).toBe(true);
  await shortcut(page, 'Control+Z');
  await expect(button(page, 'Bake Frame')).toBeVisible();
  expect(await snapshot(page)).toEqual(frame);
  await expect.poll(canTransform).toBe(false);
});
