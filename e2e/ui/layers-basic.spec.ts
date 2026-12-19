import { expect, test, type Page } from '@playwright/test';

// Layers panel: rows, selection (click / Ctrl / Shift), visibility, lock and inline rename, with
// visibility, lock and rename undoable through Ctrl+Z and redoable through Ctrl+Shift+Z.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  store: typeof import('../../src/state/store.ts');
  viewport: typeof import('../../src/app/canvas/viewportState.ts');
};

test.use({ viewport: { width: 1280, height: 800 } });

const SIZE = 64;
// Bottom -> top. Panel rows read top -> bottom: Top, Middle, Lower, Base.
const LAYERS = [
  { id: 'base', name: 'Base', rgb: [0, 0, 255] },
  { id: 'lower', name: 'Lower', rgb: [0, 255, 0] },
  { id: 'middle', name: 'Middle', rgb: [255, 255, 0] },
  { id: 'top', name: 'Top', rgb: [255, 0, 0] },
];

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ size, layers }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as Modules['documents'];
      const buffers = new Map<string, Uint8ClampedArray>();
      const tree = layers.map(({ id, name, rgb }) => {
        const pixels = new Uint8ClampedArray(size * size * 4);
        for (let i = 0; i < pixels.length; i += 4) {
          pixels.set([...rgb, 255], i);
        }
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
          blendMode: 'normal' as const,
          buffer: `buf-${id}`,
          width: size,
          height: size,
          offsetX: 0,
          offsetY: 0,
        };
      });
      documents.openLoadedDocument({
        doc: {
          id: 'layers-doc',
          name: 'Layers',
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
        name: 'Layers',
        filePath: 'C:/layers.pvs',
      });
    },
    { size: SIZE, layers: LAYERS },
  );
  await expect(rows(page)).toHaveCount(4);
});

const panel = (page: Page) => page.locator('[data-slot="layers"]');
const list = (page: Page) => panel(page).getByRole('listbox', { name: 'Layer list' });
const rows = (page: Page) => panel(page).getByRole('option');
const row = (page: Page, id: string) => panel(page).locator(`[data-layer-id="${id}"]`);
const rowName = (page: Page, id: string) => row(page, id).locator('.layer-row__name');

async function docState(page: Page) {
  return page.evaluate(async () => {
    const m = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const state = m.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      active: entry.doc.activeLayerId,
      selected: entry.doc.selectedLayerIds,
      layers: entry.doc.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        visible: layer.visible,
        locked: layer.locked,
      })),
      undo: entry.history.undoLabels(),
    };
  });
}

async function layer(page: Page, id: string) {
  return (await docState(page)).layers.find((entry) => entry.id === id)!;
}

/** RGB the canvas shows at the document centre (rendered and read back in one task). */
async function centrePixel(page: Page) {
  return page.evaluate(async () => {
    const m = (await import('/src/app/canvas/viewportState.ts' as string)) as Modules['viewport'];
    const probe = (
      window as unknown as { __pvCanvas: { canvas: HTMLCanvasElement; flush(): boolean } }
    ).__pvCanvas;
    // Nothing is drawn when nothing changed and the drawing buffer is not preserved: replace a
    // buffer (never mutated in place) so the flush draws a fresh frame to read back.
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const buffers = store.getAppStore().getState().bufferStore;
    buffers.set('buf-base', buffers.get('buf-base')!.slice());
    probe.flush();
    const { canvas } = probe;
    const view = m.getViewport('layers-doc')!;
    const x = Math.floor(view.panX + 32 * view.zoom);
    const y = Math.floor(view.panY + 32 * view.zoom);
    const gl = canvas.getContext('webgl2')!;
    const pixel = new Uint8Array(4);
    gl.readPixels(x, canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return [pixel[0], pixel[1], pixel[2]];
  });
}

test('rows list the topmost layer first under a LAYERS // n header', async ({ page }) => {
  await expect(panel(page).locator('.layers-panel__title')).toHaveText('LAYERS // 04');
  await expect(rows(page).locator('.layer-row__name')).toHaveText([
    'Top',
    'Middle',
    'Lower',
    'Base',
  ]);
  await expect(row(page, 'top')).toHaveAttribute('data-active', '');
  await expect(row(page, 'top')).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, 'top')).toHaveCSS('height', '28px');
  await expect(row(page, 'top').locator('canvas.layer-row__thumb')).toHaveCSS('width', '20px');
});

test('click selects, Ctrl-click toggles, Shift-click selects the visual range', async ({
  page,
}) => {
  await rowName(page, 'lower').click();
  expect(await docState(page)).toMatchObject({ active: 'lower', selected: ['lower'] });

  await rowName(page, 'top').click({ modifiers: ['Control'] });
  expect(await docState(page)).toMatchObject({ active: 'top', selected: ['lower', 'top'] });
  await expect(row(page, 'lower')).toHaveAttribute('data-selected', '');
  await expect(row(page, 'lower')).not.toHaveAttribute('data-active', '');

  await rowName(page, 'lower').click({ modifiers: ['Control'] });
  expect(await docState(page)).toMatchObject({ active: 'top', selected: ['top'] });

  await rowName(page, 'lower').click({ modifiers: ['Shift'] });
  const state = await docState(page);
  expect(state).toMatchObject({ active: 'top', selected: ['top', 'middle', 'lower'] });
  await expect(panel(page).locator('[aria-selected="true"]')).toHaveCount(3);
  // Selection is never an undo step.
  expect(state.undo).toEqual([]);
});

test('visibility toggles the canvas and undoes/redoes', async ({ page }) => {
  // The canvas mounts and fits the new document on a later frame.
  await expect.poll(() => centrePixel(page)).toEqual([255, 0, 0]);
  await row(page, 'top').getByRole('button', { name: 'Hide layer' }).click();
  expect((await layer(page, 'top')).visible).toBe(false);
  await expect(row(page, 'top')).toHaveAttribute('data-hidden', '');
  expect(await centrePixel(page)).toEqual([255, 255, 0]);
  expect((await docState(page)).undo).toEqual(['Hide Layer']);

  await page.keyboard.press('Control+Z');
  expect((await layer(page, 'top')).visible).toBe(true);
  expect(await centrePixel(page)).toEqual([255, 0, 0]);

  await page.keyboard.press('Control+Shift+Z');
  expect((await layer(page, 'top')).visible).toBe(false);
  expect(await centrePixel(page)).toEqual([255, 255, 0]);

  await row(page, 'top').getByRole('button', { name: 'Show layer' }).click();
  expect((await layer(page, 'top')).visible).toBe(true);
});

test('lock toggles, shows its glyph and undoes/redoes', async ({ page }) => {
  const lock = row(page, 'middle').locator('.layer-row__lock');
  await row(page, 'middle').hover();
  await row(page, 'middle').getByRole('button', { name: 'Lock layer' }).click();
  expect((await layer(page, 'middle')).locked).toBe(true);
  await expect(row(page, 'middle')).toHaveAttribute('data-locked', '');
  await page.mouse.move(5, 5);
  await expect(lock).not.toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  expect((await docState(page)).undo).toEqual(['Lock Layer']);

  await page.keyboard.press('Control+Z');
  expect((await layer(page, 'middle')).locked).toBe(false);
  await expect(lock).toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  await page.keyboard.press('Control+Shift+Z');
  expect((await layer(page, 'middle')).locked).toBe(true);
});

test('double-click renames inline; empty names are rejected; undo/redo', async ({ page }) => {
  await rowName(page, 'lower').dblclick();
  const input = row(page, 'lower').getByRole('textbox', { name: 'Layer name' });
  await expect(input).toBeFocused();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Enter');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  expect((await layer(page, 'lower')).name).toBe('Lower');

  await page.keyboard.type('Grass');
  await page.keyboard.press('Enter');
  await expect(input).toHaveCount(0);
  await expect(rowName(page, 'lower')).toHaveText('Grass');
  await expect(list(page)).toBeFocused();
  expect((await docState(page)).undo).toEqual(['Rename Layer']);

  await page.keyboard.press('Control+Z');
  await expect(rowName(page, 'lower')).toHaveText('Lower');
  await page.keyboard.press('Control+Shift+Z');
  await expect(rowName(page, 'lower')).toHaveText('Grass');
});

test('keyboard: arrows move the active layer, Enter renames, Esc cancels', async ({ page }) => {
  await rowName(page, 'top').click();
  await expect(list(page)).toBeFocused();

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  expect(await docState(page)).toMatchObject({ active: 'lower', selected: ['lower'] });
  await expect(row(page, 'lower')).toHaveAttribute('data-active', '');
  await page.keyboard.press('ArrowUp');
  expect((await docState(page)).active).toBe('middle');

  await page.keyboard.press('Enter');
  const input = row(page, 'middle').getByRole('textbox', { name: 'Layer name' });
  await expect(input).toBeFocused();
  await page.keyboard.type('Discarded');
  await page.keyboard.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(rowName(page, 'middle')).toHaveText('Middle');
  await expect(list(page)).toBeFocused();

  const state = await docState(page);
  expect(state.undo).toEqual([]);
  // Arrow keys work again after the cancelled rename.
  await page.keyboard.press('ArrowDown');
  expect((await docState(page)).active).toBe('lower');
});

test('shows an empty state without a document', async ({ page }) => {
  await page.evaluate(async () => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as Modules['documents'];
    documents.closeDocument('layers-doc');
  });
  await expect(panel(page).getByRole('listbox')).toHaveCount(0);
  await expect(panel(page)).toContainText('NO DOCUMENT');
});
