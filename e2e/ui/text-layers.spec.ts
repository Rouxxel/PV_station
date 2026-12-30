import { expect, test, type Page } from '@playwright/test';

interface TextTestWindow {
  textTest: {
    codec: typeof import('../../src/io/imageCodec.ts');
    fill: typeof import('../../src/state/actions/fill.ts');
    imageOps: typeof import('../../src/state/actions/imageOps.ts');
    layers: typeof import('../../src/state/actions/layers.ts');
    masks: typeof import('../../src/state/actions/masks.ts');
    move: typeof import('../../src/state/actions/move.ts');
    native: typeof import('../../src/io/native.ts');
    paint: typeof import('../../src/state/actions/paint.ts');
    selection: typeof import('../../src/state/actions/selection.ts');
    transform: typeof import('../../src/state/actions/transform.ts');
    state: () => import('../../src/state/store.ts').AppState;
    document: () => import('../../src/core/document/types.ts').Document;
    layer: () => import('../../src/core/document/types.ts').PixelLayer;
    answer: string | null;
  };
}

test.use({ viewport: { width: 1280, height: 900 } });

const properties = (page: Page) => page.getByRole('region', { name: 'Properties' });
const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });
const item = (page: Page, id: string) => page.locator(`[data-item-id="${id}"]`);
const apply = (page: Page) => properties(page).getByRole('button', { name: 'Apply Text Changes' });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async () => {
    const load = async <T>(path: string) => (await import(path)) as T;
    const { newDocument } = await load<typeof import('../../src/state/actions/documents.ts')>(
      '/src/state/actions/documents.ts',
    );
    const { getAppStore } =
      await load<typeof import('../../src/state/store.ts')>('/src/state/store.ts');
    const { findLayer } = await load<typeof import('../../src/core/document/ops.ts')>(
      '/src/core/document/ops.ts',
    );
    const state = () => getAppStore().getState();
    const document = () => state().documents[state().activeDocumentId!]!.doc;
    const hooks: TextTestWindow['textTest'] = {
      codec: await load('/src/io/imageCodec.ts'),
      fill: await load('/src/state/actions/fill.ts'),
      imageOps: await load('/src/state/actions/imageOps.ts'),
      layers: await load('/src/state/actions/layers.ts'),
      masks: await load('/src/state/actions/masks.ts'),
      move: await load('/src/state/actions/move.ts'),
      native: await load('/src/io/native.ts'),
      paint: await load('/src/state/actions/paint.ts'),
      selection: await load('/src/state/actions/selection.ts'),
      transform: await load('/src/state/actions/transform.ts'),
      state,
      document,
      layer: () => {
        const doc = document();
        const layer = findLayer(doc.layers, doc.activeLayerId!);
        if (layer?.kind !== 'pixel') throw new Error('Expected an active pixel layer');
        return layer;
      },
      answer: null,
    };
    (window as unknown as TextTestWindow).textTest = hooks;
    hooks.native.setDialogResponder(() => {
      const answer = hooks.answer;
      hooks.answer = null;
      return answer;
    });
    newDocument({ name: 'Poster', width: 160, height: 100, background: 'transparent' });
  });
});

async function addText(page: Page) {
  await page.keyboard.press('F10');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(topMenu(page, 'Layer')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'New', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(item(page, 'layer.new.layer')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(item(page, 'layer.new.text')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(properties(page).getByRole('textbox', { name: 'Text', exact: true })).toHaveValue(
    'Text',
  );
}

async function answerDialog(page: Page, path: string) {
  await page.evaluate((answer) => {
    (window as unknown as TextTestWindow).textTest.answer = answer;
  }, path);
}

async function shortcut(page: Page, keys: string) {
  await properties(page).locator('.dock-panel__header').click();
  await page.keyboard.press(keys);
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const h = (window as unknown as TextTestWindow).textTest;
    const { id, text, buffer, width, height, offsetX, offsetY } = h.layer();
    return {
      id,
      text,
      width,
      height,
      offsetX,
      offsetY,
      pixels: [...h.state().bufferStore.get(buffer)!],
    };
  });
}

async function exportImage(page: Page, path: string) {
  await shortcut(page, 'Control+Shift+E');
  await answerDialog(page, path);
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Export/ })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(async (file) => {
        const h = (window as unknown as TextTestWindow).textTest;
        return (await h.native.listDir('/virtual')).includes(file.split('/').at(-1)!);
      }, path),
    )
    .toBe(true);
  return page.evaluate(async (file) => {
    const h = (window as unknown as TextTestWindow).textTest;
    const { pixels, width, height } = await h.codec.decodeImage(await h.native.readFile(file));
    return {
      width,
      height,
      corner: [...pixels.subarray(0, 4)],
      visible: pixels.some((n, i) => i % 4 === 3 && n > 0),
      hasRedText: pixels.some(
        (n, i) =>
          i % 4 === 0 &&
          n > 220 &&
          pixels[i + 1]! < 70 &&
          pixels[i + 2]! < 70 &&
          pixels[i + 3] === 255,
      ),
    };
  }, path);
}

test('text properties are keyboard operable and survive undo, project reopen and still export', async ({
  page,
}) => {
  await addText(page);
  const panel = properties(page);
  const content = panel.getByRole('textbox', { name: 'Text', exact: true });
  await content.focus();
  await content.press('Control+A');
  await page.keyboard.type('Title');
  await content.press('Enter');
  await page.keyboard.type('Two');
  await content.press('Tab');
  const family = panel.getByRole('textbox', { name: 'Font family' });
  await expect(family).toBeFocused();
  await family.fill('PV Missing Font E2E 13762');
  await panel.getByRole('spinbutton', { name: 'Size (px)', exact: true }).fill('20');
  await panel.getByRole('combobox', { name: 'Alignment' }).press('End');
  await panel.getByLabel('Text color').fill('#eb2020');
  await panel.getByRole('checkbox', { name: 'Background box' }).press('Space');
  await panel.getByLabel('Background color').fill('#e0e4f2');
  await panel.getByRole('spinbutton', { name: 'Padding (px)' }).fill('6');
  await apply(page).press('Enter');
  await expect(panel.getByRole('status')).toHaveText(/Missing font.*Space Grotesk Variable/);
  const styled = await snapshot(page);
  expect(styled.text).toEqual({
    text: 'Title\nTwo',
    fontFamily: 'PV Missing Font E2E 13762',
    fontSize: 20,
    color: [235, 32, 32, 255],
    alignment: 'right',
    background: { color: [224, 228, 242, 255], padding: 6 },
  });

  await shortcut(page, 'Control+Z');
  await expect(content).toHaveValue('Text');
  await shortcut(page, 'Control+Shift+Z');
  await expect(content).toHaveValue('Title\nTwo');
  expect(await snapshot(page)).toEqual(styled);

  const project = '/virtual/poster.pvs';
  await answerDialog(page, project);
  await shortcut(page, 'Control+S');
  await expect(page.locator('[data-slot="status"] [data-cell="save"]')).toHaveText('SAVED');
  await shortcut(page, 'Control+W');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await answerDialog(page, project);
  await shortcut(page, 'Control+O');
  await expect(content).toHaveValue('Title\nTwo');
  await expect(panel.getByRole('status')).toHaveText(/Missing font/);
  expect(await snapshot(page)).toEqual(styled);
  expect(await exportImage(page, '/virtual/visible.png')).toEqual({
    width: 160,
    height: 100,
    corner: [224, 228, 242, 255],
    visible: true,
    hasRedText: true,
  });

  await page.evaluate(() => {
    const h = (window as unknown as TextTestWindow).textTest;
    h.layers.setVisible(h.layer().id, false);
  });
  expect(await exportImage(page, '/virtual/hidden.png')).toEqual({
    width: 160,
    height: 100,
    corner: [0, 0, 0, 0],
    visible: false,
    hasRedText: false,
  });
  await content.fill('Edited after reopening');
  await apply(page).press('Enter');
  await expect.poll(async () => (await snapshot(page)).text?.text).toBe('Edited after reopening');
});

test('only rasterized text accepts direct pixel edits and undo restores its source', async ({
  page,
}) => {
  await addText(page);
  await page.evaluate(() => {
    const h = (window as unknown as TextTestWindow).textTest;
    h.layers.setLocked(h.layer().id, true);
  });
  await expect(properties(page).getByRole('textbox', { name: 'Text', exact: true })).toBeDisabled();
  await topMenu(page, 'Layer').click();
  await expect(item(page, 'layer.rasterize-text')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const h = (window as unknown as TextTestWindow).textTest;
    h.layers.setLocked(h.layer().id, false);
  });

  for (const [menu, id] of [
    ['Edit', 'edit.fill'],
    ['Edit', 'edit.free-transform'],
    ['Filter', 'filter.sharpen'],
  ] as const) {
    await topMenu(page, menu).click();
    await expect(item(page, id)).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }

  const before = await snapshot(page);
  const blocked = await page.evaluate(async () => {
    const h = (window as unknown as TextTestWindow).textTest;
    h.selection.selectAll();
    const selectionMove = h.move.beginMove();
    const transform = await h.transform.beginTransform();
    const paint = h.paint.resolveTarget(h.document());
    h.selection.deselect();
    const maskAdded = h.masks.addMask('reveal');
    const maskTarget = h.masks.getPaintTarget(h.document().id, h.document());
    const maskFill = await h.fill.fillSelection({
      contents: 'black',
      opacity: 1,
      blendMode: 'normal',
    });
    const maskApply = h.masks.applyMask();
    h.masks.setPaintTarget('layer');
    return { selectionMove, transform, paint, maskAdded, maskTarget, maskFill, maskApply };
  });
  expect(blocked).toEqual({
    selectionMove: false,
    transform: false,
    paint: null,
    maskAdded: true,
    maskTarget: 'mask',
    maskFill: true,
    maskApply: false,
  });
  expect(await snapshot(page)).toEqual(before);

  await topMenu(page, 'Layer').click();
  await item(page, 'layer.rasterize-text').click();
  await expect(properties(page).getByRole('textbox', { name: 'Text', exact: true })).toHaveCount(0);
  expect(await snapshot(page)).toEqual({ ...before, text: undefined });

  await topMenu(page, 'Filter').click();
  await expect(item(page, 'filter.sharpen')).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  expect(
    await page.evaluate(async () => {
      const h = (window as unknown as TextTestWindow).textTest;
      return h.fill.fillSelection({ contents: 'white', opacity: 1, blendMode: 'normal' });
    }),
  ).toBe(true);
  expect((await snapshot(page)).pixels).not.toEqual(before.pixels);

  await shortcut(page, 'Control+Z');
  await shortcut(page, 'Control+Z');
  await expect(properties(page).getByRole('textbox', { name: 'Text', exact: true })).toHaveValue(
    'Text',
  );
  expect(await snapshot(page)).toEqual(before);
});

test('image operations preserve editable text when they only reposition its pixels', async ({
  page,
}) => {
  await addText(page);
  const before = await snapshot(page);
  const result = await page.evaluate(async () => {
    const h = (window as unknown as TextTestWindow).textTest;
    const crop = { x: 0, y: 0, width: 4, height: 4 };
    const destructiveCrop = await h.imageOps.cropDocument(crop, { deleteCropped: true });
    const rotate = await h.imageOps.rotateCanvas('90cw');
    const flip = await h.imageOps.flipCanvas('horizontal');
    const resize = await h.imageOps.resizeImage({
      width: 80,
      height: 50,
      ppi: 72,
      resample: true,
      method: 'nearest',
    });
    const metadata = await h.imageOps.resizeImage({
      width: 160,
      height: 100,
      ppi: 150,
      resample: false,
      method: 'nearest',
    });
    const move = await h.move.nudge(3, 2);
    const safeCrop = await h.imageOps.cropDocument(crop, { deleteCropped: false });
    const canvas = await h.imageOps.resizeCanvas({
      width: 10,
      height: 10,
      anchor: 'bottom-right',
      extension: 'transparent',
    });
    return { destructiveCrop, rotate, flip, resize, metadata, move, safeCrop, canvas };
  });
  expect(result).toEqual({
    destructiveCrop: false,
    rotate: false,
    flip: false,
    resize: false,
    metadata: true,
    move: true,
    safeCrop: true,
    canvas: true,
  });
  expect(await snapshot(page)).toEqual({ ...before, offsetX: 9, offsetY: 8 });
});
