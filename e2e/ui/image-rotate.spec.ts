import { expect, test, type Page } from '@playwright/test';

// Image > Rotate Canvas and Image > Trim… through the real menus. Rotation is verified as an
// exact permutation of the flattened CPU composite; undo must restore every byte.

type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ReferenceModule = typeof import('../../src/core/compositing/reference.ts');
type SelectionCoreModule = typeof import('../../src/core/selection/selection.ts');
type Document = import('../../src/core/document/types.ts').Document;

test.use({ viewport: { width: 1280, height: 800 } });

const W = 5;
const H = 4;

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
});

/** Opens a small flat fixture with unique pixels, a mask, an offset layer, guides and selection. */
async function openRotateFixture(page: Page): Promise<void> {
  await page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      const selection = (await import(
        '/src/core/selection/selection.ts' as string
      )) as SelectionCoreModule;
      const basePixels = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          basePixels.set(
            [(x * 41 + y * 17) % 256, (x * 9 + y * 61) % 256, 7, 255],
            (y * w + x) * 4,
          );
        }
      }
      const patchPixels = new Uint8ClampedArray(3 * 2 * 4);
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 3; x++) {
          patchPixels.set([220 - x * 30, 20 + y * 90, 90 + x, 128 + x * 40], (y * 3 + x) * 4);
        }
      }
      const mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = 80 + ((i * 19) % 176);
      const alpha = new Uint8Array(w * h);
      alpha[1 * w + 1] = 255;
      alpha[2 * w + 3] = 255;
      const layer = (
        id: string,
        width: number,
        height: number,
        offsetX: number,
        offsetY: number,
        extra: Record<string, unknown> = {},
      ) => ({
        id,
        name: id,
        kind: 'pixel' as const,
        visible: true,
        locked: false,
        opacity: 1,
        mask: null as { buffer: string; enabled: boolean } | null,
        clipped: false,
        blendMode: 'normal' as const,
        buffer: `buf-${id}`,
        width,
        height,
        offsetX,
        offsetY,
        ...extra,
      });
      const doc: Document = {
        id: 'rotate-fixture',
        name: 'Rotate',
        width: w,
        height: h,
        ppi: 72,
        layers: [
          layer('base', w, h, 0, 0, { mask: { buffer: 'mask-base', enabled: true } }),
          layer('patch', 3, 2, -1, 1),
        ],
        activeLayerId: 'base',
        selectedLayerIds: ['base'],
        selection: selection.selectionFromAlpha(w, h, alpha),
        guides: [
          { id: 'gx', axis: 'x', position: 2.5 },
          { id: 'gy', axis: 'y', position: 1 },
        ],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      };
      documents.openLoadedDocument({
        doc,
        name: 'Rotate',
        filePath: 'C:/rotate.pvs',
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          ['buf-base', basePixels],
          ['buf-patch', patchPixels],
          ['mask-base', mask],
        ]),
      });
    },
    { w: W, h: H },
  );
  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(2);
}

/** Opens an 8×6 transparent fixture whose only opaque content is x 3..5, y 2..3. */
async function openTrimFixture(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    const w = 8;
    const h = 6;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 2; y < 4; y++) {
      for (let x = 3; x < 6; x++) pixels.set([x, y, 200, 255], (y * w + x) * 4);
    }
    const doc: Document = {
      id: 'trim-fixture',
      name: 'Trim',
      width: w,
      height: h,
      ppi: 72,
      layers: [
        {
          id: 'base',
          name: 'base',
          kind: 'pixel' as const,
          visible: true,
          locked: false,
          opacity: 1,
          mask: null,
          clipped: false,
          blendMode: 'normal' as const,
          buffer: 'buf-base',
          width: w,
          height: h,
          offsetX: 0,
          offsetY: 0,
        },
      ],
      activeLayerId: 'base',
      selectedLayerIds: ['base'],
      selection: null,
      guides: [],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    };
    documents.openLoadedDocument({
      doc,
      name: 'Trim',
      filePath: 'C:/trim.pvs',
      buffers: new Map<string, Uint8ClampedArray | Uint8Array>([['buf-base', pixels]]),
    });
  });
  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(1);
}

interface Snapshot {
  width: number;
  height: number;
  layers: unknown;
  guides: unknown;
  selection: unknown;
  buffers: Record<string, number[]>;
  undo: string | null;
}

async function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      width: entry.doc.width,
      height: entry.doc.height,
      layers: JSON.parse(JSON.stringify(entry.doc.layers)) as unknown,
      guides: JSON.parse(JSON.stringify(entry.doc.guides)) as unknown,
      selection: entry.doc.selection
        ? {
            width: entry.doc.selection.width,
            height: entry.doc.selection.height,
            alpha: Array.from(entry.doc.selection.alpha),
            bounds: { ...entry.doc.selection.bounds },
          }
        : null,
      buffers: Object.fromEntries(
        [...state.bufferStore].map(([id, pixels]) => [id, Array.from(pixels)]),
      ),
      undo: entry.history.undoLabel,
    };
  });
}

/** CPU-reference composite of the active document as plain bytes. */
async function composite(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const reference = (await import(
      '/src/core/compositing/reference.ts' as string
    )) as ReferenceModule;
    const state = store.getAppStore().getState();
    const doc = state.documents[state.activeDocumentId!]!.doc;
    return Array.from(reference.compositeDocument(doc, state.bufferStore).toStraightRgba8());
  });
}

function rotateCwRgba(source: readonly number[], width: number, height: number): number[] {
  const out = new Array<number>(source.length).fill(0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = height - 1 - y;
      const dy = x;
      const src = (y * width + x) * 4;
      const dst = (dy * height + dx) * 4;
      for (let c = 0; c < 4; c++) out[dst + c] = source[src + c]!;
    }
  }
  return out;
}

async function openImageMenu(page: Page): Promise<void> {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Image', exact: true }).click();
}

test('Rotate Canvas 90° CW is the exact composite permutation and undoes byte-identically', async ({
  page,
}) => {
  await openRotateFixture(page);
  const before = await snapshot(page);
  const beforeComposite = await composite(page);

  await openImageMenu(page);
  await page.getByRole('menuitem', { name: 'Rotate Canvas' }).hover();
  await page.locator('[data-item-id="image.rotate.90-cw"]').click();

  const after = await snapshot(page);
  expect([after.width, after.height]).toEqual([H, W]);
  expect(after.undo).toBe('Rotate Canvas');
  expect(await composite(page)).toEqual(rotateCwRgba(beforeComposite, W, H));
  expect(after.guides).toEqual([
    { id: 'gx', axis: 'y', position: 2.5 },
    { id: 'gy', axis: 'x', position: 3 },
  ]);

  await page.keyboard.press('Control+z');
  await expect.poll(() => snapshot(page)).toEqual(before);
});

test('Reveal All grows the canvas to pixels outside it through the menu', async ({ page }) => {
  await openRotateFixture(page);
  await openImageMenu(page);
  await page.locator('[data-item-id="image.reveal-all"]').click();

  const after = await snapshot(page);
  expect([after.width, after.height]).toEqual([6, 4]);
  expect(after.undo).toBe('Reveal All');
  const layers = after.layers as { id: string; offsetX: number; offsetY: number }[];
  expect(layers.map((layer) => [layer.id, layer.offsetX, layer.offsetY])).toEqual([
    ['base', 1, 0],
    ['patch', 0, 1],
  ]);
});

test('Trim… removes the transparent border through its dialog', async ({ page }) => {
  await openTrimFixture(page);
  await openImageMenu(page);
  await page.locator('[data-item-id="image.trim"]').click();
  const dialog = page.locator('[data-dialog-id="trim"]');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('trim-based-on')).toHaveAttribute('data-value', 'transparent');
  for (const side of ['top', 'bottom', 'left', 'right']) {
    await expect(page.getByTestId(`trim-${side}`)).toBeChecked();
  }

  await dialog.locator('[data-dialog-primary]').click();
  await expect(dialog).toHaveCount(0);
  const after = await snapshot(page);
  expect([after.width, after.height]).toEqual([3, 2]);
  expect(after.undo).toBe('Trim');
  expect(after.buffers['buf-base']!.length).toBe(3 * 2 * 4);
  expect(after.buffers['buf-base']!.slice(0, 4)).toEqual([3, 2, 200, 255]);
});
