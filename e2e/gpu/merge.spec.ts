import { expect, test, type Page } from '@playwright/test';

// Merge Down, Merge Visible and Flatten Image: the GPU composite before and after each merge
// matches within 1/255 per channel, and undo restores the original layers exactly.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  store: typeof import('../../src/state/store.ts');
  renderer: typeof import('../../src/render/renderer.ts');
};

const SIZE = 32;
const TOLERANCE = 1;

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(async (size) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as Modules['documents'];
    const rgba = (fill: (x: number, y: number) => number[]) => {
      const pixels = new Uint8ClampedArray(size * size * 4);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const [r, g, b, a] = fill(x, y) as [number, number, number, number];
          // Colour under alpha 0 cannot survive the premultiplied GPU textures: keep it 0.
          pixels.set(a === 0 ? [0, 0, 0, 0] : [r, g, b, a], (y * size + x) * 4);
        }
      }
      return pixels;
    };
    const mask = new Uint8Array(size * size);
    for (let i = 0; i < mask.length; i++) mask[i] = ((i % size) * 8 + 7) & 255;
    const buffers = new Map<string, Uint8ClampedArray | Uint8Array>([
      ['buf-base', rgba((x, y) => [x * 8, y * 8, 128, 255])],
      [
        'buf-mult',
        rgba((x, y) => [255 - x * 4, 90 + y * 5, (x * y) % 256, 60 + ((x + y) % 4) * 60]),
      ],
      ['buf-mid', rgba((x, y) => [200, (x * 13) % 256, 40, (x + y) % 3 === 0 ? 0 : 140 + y * 3])],
      ['buf-hidden', rgba(() => [255, 0, 0, 255])],
      ['buf-top', rgba((x, y) => [20, 220, 255, y % 4 < 2 ? 0 : 90 + x * 5])],
      ['mask-mult', mask],
    ]);
    const layer = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      kind: 'pixel' as const,
      name: id[0]!.toUpperCase() + id.slice(1),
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
      ...extra,
    });
    documents.openLoadedDocument({
      doc: {
        id: 'merge-doc',
        name: 'Merge',
        width: size,
        height: size,
        ppi: 72,
        // Bottom -> top: opaque base, masked Multiply at 75 %, 50 % layer, hidden layer, top.
        layers: [
          layer('base'),
          layer('mult', {
            blendMode: 'multiply',
            opacity: 0.75,
            mask: { buffer: 'mask-mult', enabled: true },
          }),
          layer('mid', { opacity: 0.5 }),
          layer('hidden', { visible: false }),
          layer('top'),
        ],
        activeLayerId: 'mult',
        selectedLayerIds: ['mult'],
        selection: null,
        guides: [],
        guidesLocked: false,
        colorSpace: 'srgb-8',
      },
      buffers,
      name: 'Merge',
      filePath: 'C:/merge.pvs',
    });
  }, SIZE);
  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(5);
});

/** The active document's composite from a headless GPU renderer, straight RGBA8. */
async function gpuComposite(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const { Renderer } = (await import('/src/render/renderer.ts' as string)) as Modules['renderer'];
    const state = store.getAppStore().getState();
    const renderer = new Renderer({ passes: [] });
    try {
      renderer.attach(document.createElement('canvas'));
      renderer.setDocument(state.documents[state.activeDocumentId!]!.doc, state.bufferStore);
      return Array.from(renderer.readComposite());
    } finally {
      renderer.dispose();
    }
  });
}

/** Layer tree, selection, undo labels and every buffer's bytes. */
async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      layers: JSON.parse(JSON.stringify(entry.doc.layers)) as unknown,
      active: entry.doc.activeLayerId,
      selected: entry.doc.selectedLayerIds,
      buffers: Object.fromEntries(
        [...state.bufferStore].map(([id, pixels]) => [id, Array.from(pixels)]),
      ),
      undo: entry.history.undoLabels(),
    };
  });
}

/** Channel indices differing by more than the tolerance (first 20). */
function mismatches(after: number[], before: number[]): string[] {
  if (after.length !== before.length) return [`length ${after.length} vs ${before.length}`];
  const bad: string[] = [];
  for (let i = 0; i < after.length; i++) {
    if (Math.abs(after[i]! - before[i]!) > TOLERANCE) bad.push(`${i}: ${after[i]} vs ${before[i]}`);
  }
  return bad.slice(0, 20);
}

async function openLayerMenu(page: Page) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Layer', exact: true }).click();
  return page.getByRole('menu', { name: 'Layer' });
}

async function undoRestores(page: Page, original: Awaited<ReturnType<typeof snapshot>>) {
  await page.keyboard.press('Control+Z');
  await expect.poll(async () => (await snapshot(page)).undo).toEqual(original.undo);
  expect(await snapshot(page)).toEqual(original);
}

test('Merge Down (Ctrl+E) keeps the look and undoes exactly', async ({ page }) => {
  const before = await gpuComposite(page);
  const original = await snapshot(page);
  // Sanity: the fixture is not uniform and the Multiply layer matters.
  expect(new Set(before).size).toBeGreaterThan(50);

  await page.keyboard.press('Control+E');
  await expect.poll(async () => (await snapshot(page)).undo.at(-1)).toBe('Merge Down');
  const merged = await snapshot(page);
  expect((merged.layers as { id: string }[]).map((l) => l.id)).toEqual([
    'base',
    'mid',
    'hidden',
    'top',
  ]);
  expect(merged.layers).toMatchObject([
    { name: 'Base', blendMode: 'normal', opacity: 1, mask: null },
    {},
    {},
    {},
  ]);
  expect(mismatches(await gpuComposite(page), before)).toEqual([]);

  await undoRestores(page, original);
});

test('Merge Visible keeps the look and the hidden layer, and undoes exactly', async ({ page }) => {
  const before = await gpuComposite(page);
  const original = await snapshot(page);
  const menu = await openLayerMenu(page);
  await menu.getByRole('menuitem', { name: /Merge Visible/ }).click();
  await expect.poll(async () => (await snapshot(page)).undo.at(-1)).toBe('Merge Visible');
  const merged = await snapshot(page);
  expect((merged.layers as { id: string }[]).map((l) => l.id)).toEqual(['mult', 'hidden']);
  expect(mismatches(await gpuComposite(page), before)).toEqual([]);

  await undoRestores(page, original);
});

test('Flatten Image keeps the look in one Background layer, and undoes exactly', async ({
  page,
}) => {
  const before = await gpuComposite(page);
  const original = await snapshot(page);
  const menu = await openLayerMenu(page);
  await menu.getByRole('menuitem', { name: /Flatten Image/ }).click();
  await expect.poll(async () => (await snapshot(page)).undo.at(-1)).toBe('Flatten Image');
  const flat = await snapshot(page);
  expect(flat.layers).toMatchObject([{ name: 'Background', opacity: 1, blendMode: 'normal' }]);
  expect(Object.keys(flat.buffers)).toHaveLength(1);
  // The base is opaque, so flattening onto white changes nothing visible.
  expect(mismatches(await gpuComposite(page), before)).toEqual([]);

  await undoRestores(page, original);
});

test('a refused merge shows its notice in the Layers panel footer', async ({ page }) => {
  const readout = page.locator('[data-slot="layers"] .layers-panel__readout');
  const history = (await snapshot(page)).undo;
  const merged = await page.evaluate(async () => {
    const layers = (await import(
      '/src/state/actions/layers.ts' as string
    )) as typeof import('../../src/state/actions/layers.ts');
    const merge = (await import(
      '/src/state/actions/layerMerge.ts' as string
    )) as typeof import('../../src/state/actions/layerMerge.ts');
    layers.selectLayer('base');
    return merge.mergeDown();
  });
  expect(merged).toBe(false);
  await expect(readout).toHaveText('NO LAYER BELOW');
  expect((await snapshot(page)).undo).toEqual(history);
});

test('Merge Down is disabled for the bottom layer and shows Ctrl+E', async ({ page }) => {
  await page.evaluate(async () => {
    const layers = await import('/src/state/actions/layers.ts' as string);
    (layers as typeof import('../../src/state/actions/layers.ts')).selectLayer('base');
  });
  const menu = await openLayerMenu(page);
  const item = menu.getByRole('menuitem', { name: /Merge Down/ });
  await expect(item).toContainText('Ctrl+E');
  await expect(item).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByRole('menuitem', { name: /Merge Visible/ })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});
