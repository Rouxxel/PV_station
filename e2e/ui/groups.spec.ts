import { expect, test, type Page } from '@playwright/test';
import type { Layer } from '../../src/core/document/types';

declare const process: { env: Record<string, string | undefined> };

// Group operations and the layer-tree UI. The pixel-identity checks use the CPU reference
// compositor directly: a default Pass Through group must be byte-identical to the flat stack.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  native: typeof import('../../src/io/native.ts');
  store: typeof import('../../src/state/store.ts');
};

interface TestWindow {
  __groupsTest: Modules & {
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
    dragLayoutReads: number;
  };
}

test.use({ viewport: { width: 1280, height: 800 } });

const SIZE = 16;
// Bottom -> top. Partial alpha and non-normal modes make the operation sequence visible to the
// CPU oracle: regrouping must not merely produce another opaque rectangle.
const LAYERS = [
  { id: 'base', name: 'Base', rgb: [0, 0, 255], alpha: 255, blendMode: 'normal' },
  { id: 'lower', name: 'Lower', rgb: [0, 255, 0], alpha: 180, blendMode: 'normal' },
  { id: 'middle', name: 'Middle', rgb: [255, 0, 0], alpha: 220, blendMode: 'multiply' },
  { id: 'top', name: 'Top', rgb: [255, 255, 0], alpha: 200, blendMode: 'screen' },
] as const;

test.beforeEach(async ({ page }) => {
  // Dragging rows back-to-back must not race the rows' short FLIP settling animation.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ size, layers }) => {
      const load = async <T>(url: string) => (await import(url)) as T;
      const modules: Modules = {
        documents: await load('/src/state/actions/documents.ts'),
        native: await load('/src/io/native.ts'),
        store: await load('/src/state/store.ts'),
      };
      const hooks: TestWindow['__groupsTest'] = {
        ...modules,
        answers: [],
        requests: [],
        dragLayoutReads: 0,
      };
      (window as unknown as TestWindow).__groupsTest = hooks;
      modules.native.resetVirtualFileSystem();
      modules.native.setDialogResponder((request) => {
        hooks.requests.push(request);
        return hooks.answers.shift() ?? null;
      });

      const buffers = new Map<string, Uint8ClampedArray>();
      const tree = layers.map(({ id, name, rgb, alpha, blendMode }) => {
        const pixels = new Uint8ClampedArray(size * size * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.set([...rgb, alpha], i);
        buffers.set(`buf-${id}`, pixels);
        return {
          id,
          kind: 'pixel' as const,
          name,
          visible: true,
          locked: false,
          opacity: 1,
          mask: null,
          clipped: false,
          blendMode,
          buffer: `buf-${id}`,
          width: size,
          height: size,
          offsetX: 0,
          offsetY: 0,
        };
      });
      modules.documents.openLoadedDocument({
        doc: {
          id: 'groups-doc',
          name: 'Groups',
          width: size,
          height: size,
          ppi: 72,
          layers: tree,
          activeLayerId: 'top',
          selectedLayerIds: ['top'],
          selection: null,
          guides: [],
          guidesLocked: false,
          colorSpace: 'srgb-8',
        },
        buffers,
        name: 'Groups',
        filePath: '/virtual/groups.pvs',
      });
    },
    { size: SIZE, layers: LAYERS },
  );
  await expect(rows(page)).toHaveCount(4);
});

const panel = (page: Page) => page.locator('[data-slot="layers"]');
const rows = (page: Page) => panel(page).getByRole('option');
const row = (page: Page, id: string) => panel(page).locator(`[data-layer-id="${id}"]`);
const rowName = (page: Page, id: string) => row(page, id).locator('.layer-row__name');
const names = (page: Page) => rows(page).locator('.layer-row__name');
const readout = (page: Page) => panel(page).locator('.layers-panel__readout');
const blendButton = (page: Page) => panel(page).getByRole('button', { name: 'Blend mode' });
const opacityField = (page: Page) => panel(page).getByRole('spinbutton', { name: 'OPACITY' });
const groupRow = (page: Page) => rows(page).filter({ hasText: 'Group 1' }).first();

interface ShapeLayer {
  id: string;
  name: string;
  kind: string;
  blendMode: string;
  collapsed?: boolean;
  children?: ShapeLayer[];
}

interface ActiveInfo {
  active: string | null;
  selected: string[];
  undo: string[];
  dirty: boolean;
  layers: ShapeLayer[];
}

/** Active document selection, undo labels and a nested structural summary. */
async function activeInfo(page: Page): Promise<ActiveInfo> {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__groupsTest;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const shape = (layers: typeof entry.doc.layers): ShapeLayer[] =>
      layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        kind: layer.kind,
        blendMode: layer.blendMode,
        ...(layer.kind === 'group'
          ? { collapsed: layer.collapsed, children: shape(layer.children) }
          : {}),
      }));
    return {
      active: entry.doc.activeLayerId,
      selected: [...entry.doc.selectedLayerIds],
      undo: entry.history.undoLabels(),
      dirty: entry.dirty,
      layers: shape(entry.doc.layers),
    };
  });
}

/** Straight RGBA8 composite of the active document from the CPU reference. */
async function compositeActive(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const reference = (await import(
      '/src/core/compositing/reference.ts' as string
    )) as typeof import('../../src/core/compositing/reference.ts');
    const m = (window as unknown as TestWindow).__groupsTest;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return Array.from(reference.compositeDocument(entry.doc, state.bufferStore).toStraightRgba8());
  });
}

/** Serialized active document and every referenced buffer, for save/reopen comparison. */
async function activeProjectSnapshot(page: Page) {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__groupsTest;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    const doc = JSON.parse(JSON.stringify({ ...entry.doc, selection: undefined })) as unknown;
    const buffers: Record<string, number[]> = {};
    const collect = (layers: typeof entry.doc.layers): void => {
      for (const layer of layers) {
        if (layer.kind === 'pixel') {
          buffers[layer.buffer] = Array.from(state.bufferStore.get(layer.buffer)!);
        }
        if (layer.mask) {
          buffers[layer.mask.buffer] = Array.from(state.bufferStore.get(layer.mask.buffer)!);
        }
        if (layer.kind === 'group') collect(layer.children);
      }
    };
    collect(entry.doc.layers);
    return { doc, buffers, dirty: entry.dirty };
  });
}

/** Creates Group 1 through Layer > New > Group and returns its row. */
async function newGroupFromMenu(page: Page) {
  const menubar = page.getByRole('menubar');
  await menubar.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Layer' });
  await expect(menu.getByRole('menuitem', { name: /Group Layers/ })).toContainText('Ctrl+G');
  await expect(menu.getByRole('menuitem', { name: /Ungroup Layers/ })).toContainText(
    'Ctrl+Shift+G',
  );
  await menu.getByRole('menuitem', { name: 'New', exact: true }).hover();
  await page.getByRole('menuitem', { name: 'Group', exact: true }).click();
  return groupRow(page);
}

/** Presses on a row's name and moves vertically to `targetY`, leaving the button down. */
async function startDrag(page: Page, id: string, targetY: number) {
  const box = (await rowName(page, id).boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, box.y + box.height / 2 + 6, { steps: 2 });
  await page.mouse.move(box.x + 10, targetY, { steps: 6 });
}

function firstGroup(info: ActiveInfo): ShapeLayer {
  const group = info.layers.find((layer) => layer.kind === 'group');
  if (!group) throw new Error('expected a root group');
  return group;
}

for (const theme of ['carbon', 'lab'] as const) {
  test(`a center drop creates one undoable Pass Through group in ${theme}`, async ({
    page,
  }, testInfo) => {
    if (theme === 'lab') {
      await page.getByRole('menubar').getByRole('menuitem', { name: 'View', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Theme' }).hover();
      await page.getByRole('menuitemcheckbox', { name: 'Lab' }).click();
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const before = await compositeActive(page);
    const target = row(page, 'middle');
    const box = (await target.boundingBox())!;
    await startDrag(page, 'top', box.y + box.height / 2);
    await expect(target).toHaveAttribute('data-drop-group', '');
    await expect(target).toHaveCSS('outline-style', 'dashed');
    await expect(panel(page).locator('[data-drop-inside], .layers-panel__insert')).toHaveCount(0);
    await expect(readout(page)).toHaveText('RELEASE TO GROUP');
    if (process.env['F11_SAVE_SCREENSHOTS'] === '1') {
      await panel(page).screenshot({ path: testInfo.outputPath(`drag-to-group-${theme}.png`) });
    }

    await page.mouse.up();
    await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);
    const grouped = await activeInfo(page);
    const group = firstGroup(grouped);
    expect(group.children?.map((layer) => layer.id)).toEqual(['middle', 'top']);
    expect(group.blendMode).toBe('pass-through');
    expect(grouped.selected).toEqual([group.id]);
    expect(grouped.undo).toEqual(['Group Layers']);
    expect(await compositeActive(page)).toEqual(before);

    await page.keyboard.press('Control+z');
    await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
    const undone = await activeInfo(page);
    expect(undone.undo).toEqual([]);
    expect(undone.selected).toEqual(['top']);
    await page.keyboard.press('Control+Shift+z');
    await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);
  });
}

test('drag hit testing tracks autoscroll without reading row layout on pointer moves', async ({
  page,
}) => {
  const list = panel(page).getByRole('listbox', { name: 'Layer list' });
  await list.evaluate((element) => {
    (element as HTMLElement).style.maxHeight = '60px';
  });
  const listBox = (await list.boundingBox())!;
  const source = (await rowName(page, 'top').boundingBox())!;
  const x = source.x + 10;
  await page.mouse.move(x, source.y + source.height / 2);
  await page.mouse.down();
  // Setup may measure the list once. Moving a pressed pointer should use that snapshot.
  await list.evaluate((element) => {
    const probe = (window as unknown as TestWindow).__groupsTest;
    for (const node of [element, ...element.querySelectorAll('.layer-row')]) {
      const getRect = node.getBoundingClientRect.bind(node);
      node.getBoundingClientRect = () => {
        probe.dragLayoutReads++;
        return getRect();
      };
      for (const key of ['offsetTop', 'offsetHeight', 'clientTop']) {
        const prototype = key === 'clientTop' ? Element.prototype : HTMLElement.prototype;
        const get = Object.getOwnPropertyDescriptor(prototype, key)!.get!;
        Object.defineProperty(node, key, {
          get() {
            probe.dragLayoutReads++;
            return get.call(node);
          },
        });
      }
    }
  });
  for (let step = 0; step < 13; step++) {
    await page.mouse.move(x + (step % 2), listBox.y + listBox.height - 2);
  }
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(32);
  const target = row(page, 'lower');
  const targetBox = (await target.boundingBox())!;
  await page.mouse.move(x, targetBox.y + targetBox.height / 2);
  await expect(target).toHaveAttribute('data-drop-group', '');
  const reads = await page.evaluate(
    () => (window as unknown as TestWindow).__groupsTest.dragLayoutReads,
  );
  expect(reads).toBe(0);
  await page.mouse.up();
  await expect(names(page)).toHaveText(['Middle', 'Group 1', 'Top', 'Lower', 'Base']);
});

test('locked targets and multi-row drags retain the reorder affordance', async ({ page }) => {
  const target = row(page, 'lower');
  await target.hover();
  await target.getByRole('button', { name: 'Lock layer' }).click();
  const box = (await target.boundingBox())!;
  await startDrag(page, 'top', box.y + box.height / 2);
  await expect(target).not.toHaveAttribute('data-drop-group', '');
  await expect(panel(page).locator('.layers-panel__insert')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(panel(page).locator('.layers-panel__insert')).toHaveCount(0);
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);

  await target.hover();
  await target.getByRole('button', { name: 'Unlock layer' }).click();
  await rowName(page, 'middle').click({ modifiers: ['Control'] });
  await startDrag(page, 'top', box.y + box.height - 2);
  await expect(target).not.toHaveAttribute('data-drop-group', '');
  await expect(panel(page).locator('.layers-panel__insert')).toBeVisible();
  await page.mouse.up();
  await expect(names(page)).toHaveText(['Lower', 'Top', 'Middle', 'Base']);
  expect((await activeInfo(page)).undo).toEqual(['Lock Layer', 'Unlock Layer', 'Move Layers']);
});

test('Ctrl+G groups and Ctrl+Shift+G ungroups with byte-identical Pass Through pixels', async ({
  page,
}) => {
  const before = await compositeActive(page);
  await rowName(page, 'middle').click();
  await rowName(page, 'top').click({ modifiers: ['Control'] });
  await page.keyboard.press('Control+g');

  await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);
  let info = await activeInfo(page);
  const group = firstGroup(info);
  expect(group.blendMode).toBe('pass-through');
  expect(group.children?.map((layer) => layer.id)).toEqual(['middle', 'top']);
  expect(info.active).toBe(group.id);
  expect(info.selected).toEqual([group.id]);
  expect(info.undo).toEqual(['Group Layers']);
  expect(await compositeActive(page)).toEqual(before);

  await page.keyboard.press('Control+z');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  expect(await compositeActive(page)).toEqual(before);
  await page.keyboard.press('Control+Shift+z');
  await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);

  await page.keyboard.press('Control+Shift+g');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
  info = await activeInfo(page);
  expect(info.layers.map((layer) => layer.id)).toEqual(['base', 'lower', 'middle', 'top']);
  expect(info.selected).toEqual(['middle', 'top']);
  expect(info.active).toBe('top');
  expect(info.undo).toEqual(['Group Layers', 'Ungroup Layers']);
  expect(await compositeActive(page)).toEqual(before);

  await page.keyboard.press('Control+z');
  await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);
  expect(await compositeActive(page)).toEqual(before);
  await page.keyboard.press('Control+Shift+z');
  await expect(names(page)).toHaveText(['Top', 'Middle', 'Lower', 'Base']);
});

test('groups expose Pass Through and reuse row controls; collapse is one undo step', async ({
  page,
}) => {
  await rowName(page, 'middle').click();
  await rowName(page, 'top').click({ modifiers: ['Control'] });
  await page.keyboard.press('Control+g');
  const group = groupRow(page);
  await expect(blendButton(page)).toHaveText(/Pass Through/);

  await blendButton(page).click();
  const options = page.getByRole('listbox', { name: 'Blend modes' });
  await expect(options.getByRole('option')).toHaveCount(13);
  await expect(options.getByRole('option', { name: 'Pass Through' })).toBeVisible();
  await page.keyboard.press('Escape');

  await rowName(page, 'top').click();
  await blendButton(page).click();
  await expect(options.getByRole('option')).toHaveCount(12);
  await expect(options.getByRole('option', { name: 'Pass Through' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await group.locator('.layer-row__name').click();

  await group.getByRole('button', { name: 'Collapse group' }).click();
  await expect(names(page)).toHaveText(['Group 1', 'Lower', 'Base']);
  await expect(group.getByRole('button', { name: 'Expand group' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  expect((await activeInfo(page)).undo).toEqual(['Group Layers', 'Collapse Group']);
  await page.keyboard.press('Control+z');
  await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);

  const menubar = page.getByRole('menubar');
  await menubar.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Layer Mask', exact: true }).hover();
  await page.getByRole('menuitem', { name: 'Reveal All', exact: true }).click();
  await expect(group.locator('.layer-row__mask')).toBeVisible();

  await opacityField(page).fill('50');
  await opacityField(page).press('Enter');
  await expect(group.locator('.layer-row__hint')).toContainText('50');

  await group.hover();
  await group.getByRole('button', { name: 'Lock layer' }).click();
  await expect(group).toHaveAttribute('data-locked', '');
  await group.getByRole('button', { name: 'Hide layer' }).click();
  await expect(group).toHaveAttribute('data-hidden', '');
});

test('dragging rows into and out of a group changes the tree in one undo step per drop', async ({
  page,
}) => {
  const group = await newGroupFromMenu(page);
  let info = await activeInfo(page);
  expect(info.undo).toEqual(['New Group']);
  expect(info.active).toBe(firstGroup(info).id);

  let groupBox = (await group.boundingBox())!;
  await startDrag(page, 'top', groupBox.y + groupBox.height / 2);
  await expect(group).toHaveAttribute('data-drop-inside', '');
  await page.mouse.up();
  info = await activeInfo(page);
  expect(firstGroup(info).children?.map((layer) => layer.id)).toEqual(['top']);

  groupBox = (await group.boundingBox())!;
  await startDrag(page, 'middle', groupBox.y + groupBox.height / 2);
  await page.mouse.up();
  info = await activeInfo(page);
  expect(firstGroup(info).children?.map((layer) => layer.id)).toEqual(['top', 'middle']);
  await expect(names(page)).toHaveText(['Group 1', 'Middle', 'Top', 'Lower', 'Base']);

  groupBox = (await group.boundingBox())!;
  await startDrag(page, 'middle', groupBox.y + groupBox.height - 2);
  await expect(group).not.toHaveAttribute('data-drop-inside', '');
  await expect(panel(page).locator('.layers-panel__insert')).toBeVisible();
  await page.mouse.up();

  info = await activeInfo(page);
  expect(info.layers.map((layer) => layer.id)).toEqual([
    'base',
    'lower',
    'middle',
    firstGroup(info).id,
  ]);
  expect(firstGroup(info).children?.map((layer) => layer.id)).toEqual(['top']);
  await expect(names(page)).toHaveText(['Group 1', 'Top', 'Middle', 'Lower', 'Base']);
  expect(info.undo).toEqual(['New Group', 'Move Layers', 'Move Layers', 'Move Layers']);
});

test('locked selections refuse grouping and ungrouping with the standard notice', async ({
  page,
}) => {
  await rowName(page, 'top').hover();
  await row(page, 'top').getByRole('button', { name: 'Lock layer' }).click();
  await page.keyboard.press('Control+g');
  await expect(readout(page)).toHaveText('LAYER LOCKED');
  expect((await activeInfo(page)).undo).toEqual(['Lock Layer']);

  await row(page, 'top').getByRole('button', { name: 'Unlock layer' }).click();
  await rowName(page, 'middle').click({ modifiers: ['Control'] });
  await page.keyboard.press('Control+g');
  const group = groupRow(page);
  await group.hover();
  await group.getByRole('button', { name: 'Lock layer' }).click();
  await page.keyboard.press('Control+Shift+g');
  await expect(readout(page)).toHaveText('LAYER LOCKED');
  expect((await activeInfo(page)).undo).toEqual([
    'Lock Layer',
    'Unlock Layer',
    'Group Layers',
    'Lock Layer',
  ]);
});

test('grouping beyond nesting depth 10 is refused with a panel notice', async ({ page }) => {
  await page.evaluate(() => {
    const m = (window as unknown as TestWindow).__groupsTest;
    const make = (level: number): Layer => {
      if (level > 10) {
        return {
          id: 'deep-pixel',
          kind: 'pixel',
          name: 'Deep Pixel',
          visible: true,
          locked: false,
          opacity: 1,
          mask: null,
          clipped: false,
          blendMode: 'normal',
          buffer: 'buf-base',
          width: 16,
          height: 16,
          offsetX: 0,
          offsetY: 0,
        };
      }
      return {
        id: `g${level}`,
        kind: 'group',
        name: `G${level}`,
        visible: true,
        locked: false,
        opacity: 1,
        mask: null,
        clipped: false,
        blendMode: 'pass-through',
        children:
          level === 10
            ? [make(11), { ...make(11), id: 'deep-source', name: 'Deep Source' }]
            : [make(level + 1)],
        collapsed: false,
      };
    };
    const state = m.store.getAppStore().getState();
    m.documents.openLoadedDocument({
      doc: {
        id: 'deep-doc',
        name: 'Deep',
        width: 16,
        height: 16,
        ppi: 72,
        layers: [make(1)],
        activeLayerId: 'g1',
        selectedLayerIds: ['g1'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      },
      buffers: new Map([['buf-base', state.bufferStore.get('buf-base')!]]),
      name: 'Deep',
      filePath: '/virtual/deep.pvs',
    });
  });

  await page.keyboard.press('Control+g');
  await expect(readout(page)).toHaveText('GROUP NESTING LIMIT');
  const info = await activeInfo(page);
  expect(info.undo).toEqual([]);
  expect(info.layers.map((layer) => layer.id)).toEqual(['g1']);

  const target = row(page, 'deep-pixel');
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await startDrag(page, 'deep-source', box.y + box.height / 2);
  await expect(target).not.toHaveAttribute('data-drop-group', '');
  await expect(panel(page).locator('.layers-panel__insert')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect((await activeInfo(page)).undo).toEqual([]);
});

test('groups, collapse state and buffers round-trip through a .pvs file unchanged', async ({
  page,
}) => {
  await rowName(page, 'middle').click();
  await rowName(page, 'top').click({ modifiers: ['Control'] });
  await page.keyboard.press('Control+g');
  await groupRow(page).getByRole('button', { name: 'Collapse group' }).click();

  await page.keyboard.press('Control+s');
  await expect(page.locator('[data-slot="status"] [data-cell="save"]')).toHaveText('SAVED');
  const before = await activeProjectSnapshot(page);

  await page.keyboard.press('Control+w');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as TestWindow).__groupsTest.answers.push('/virtual/groups.pvs');
  });
  await page.keyboard.press('Control+o');
  await expect(page.getByRole('tab')).toHaveCount(1);

  const after = await activeProjectSnapshot(page);
  expect(after.dirty).toBe(false);
  expect(after.doc).toEqual(before.doc);
  expect(after.buffers).toEqual(before.buffers);
  await expect(names(page)).toHaveText(['Group 1', 'Lower', 'Base']);
});
