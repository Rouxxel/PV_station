import { expect, test, type Page } from '@playwright/test';
import {
  invertMat3,
  resample,
  resampleAlpha,
  scaleMap,
  type ResampleMethod,
} from '../../src/core/geometry/resample.ts';
import type { Mat3 } from '../../src/core/geometry/viewport.ts';
import { computeBounds } from '../../src/core/selection/selection.ts';
import type { Layer, PixelLayer } from '../../src/core/document/types.ts';

// Image > Image Size and Image > Canvas Size through their real dialogs. The resampled layer,
// mask and selection bytes are compared with the CPU reference resampler under the exact document
// inverse scale (±2/255); the on-screen GPU composite is also checked against the CPU compositor.

type Modules = {
  documents: typeof import('../../src/state/actions/documents.ts');
  store: typeof import('../../src/state/store.ts');
  selection: typeof import('../../src/core/selection/selection.ts');
  renderer: typeof import('../../src/render/renderer.ts');
  reference: typeof import('../../src/core/compositing/reference.ts');
};

const W = 12;
const H = 9;
const OUT_W = 18;
const OUT_H = 14;
const TOLERANCE = 2;

test.use({ viewport: { width: 1280, height: 800 } });

interface Snapshot {
  width: number;
  height: number;
  ppi: number;
  layers: unknown;
  guides: unknown;
  selection: { width: number; height: number; alpha: number[]; bounds: unknown } | null;
  buffers: Record<string, number[]>;
  undo: string | null;
}

/** Opens the fixture: opaque base with a mask, an offset partial-alpha patch, guides, selection. */
async function openFixture(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as Modules['documents'];
      const selection = (await import(
        '/src/core/selection/selection.ts' as string
      )) as Modules['selection'];
      const store = (await import('/src/state/store.ts' as string)) as Modules['store'];

      const basePixels = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          basePixels.set([(x * 23) % 256, (y * 31) % 256, (x * y * 7) % 256, 255], (y * w + x) * 4);
        }
      }
      const pw = 8;
      const ph = 5;
      const patchPixels = new Uint8ClampedArray(pw * ph * 4);
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          const alpha = (x + y) % 4 === 0 ? 0 : 80 + ((x * 37 + y * 17) % 176);
          const pixel = alpha === 0 ? [0, 0, 0, 0] : [255 - x * 19, 30 + y * 31, x * 11, alpha];
          patchPixels.set(pixel, (y * pw + x) * 4);
        }
      }
      const mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = (i * 13 + 5) % 256;
      const alpha = new Uint8Array(w * h);
      for (let y = 2; y < 7; y++) {
        for (let x = 2; x < 8; x++) alpha[y * w + x] = x === 2 || y === 2 ? 128 : 255;
      }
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
        mask: null,
        clipped: false,
        blendMode: 'normal' as const,
        buffer: `buf-${id}`,
        width,
        height,
        offsetX,
        offsetY,
        ...extra,
      });
      documents.openLoadedDocument({
        doc: {
          id: 'image-size-fixture',
          name: 'Image Size',
          width: w,
          height: h,
          ppi: 72,
          layers: [
            layer('base', w, h, 0, 0, { mask: { buffer: 'mask-base', enabled: true } }),
            layer('patch', pw, ph, -2, 3),
          ],
          activeLayerId: 'base',
          selectedLayerIds: ['base'],
          selection: selection.selectionFromAlpha(w, h, alpha),
          guides: [
            { id: 'gx', axis: 'x', position: 4 },
            { id: 'gy', axis: 'y', position: 6 },
          ],
          guidesLocked: false,
          colorSpace: 'srgb-8',
        },
        buffers: new Map<string, Uint8ClampedArray | Uint8Array>([
          ['buf-base', basePixels],
          ['buf-patch', patchPixels],
          ['mask-base', mask],
        ]),
        name: 'Image Size',
        filePath: 'C:/image-size.pvs',
      });
      store.getAppStore().setState({ colors: { fg: '#112233', bg: '#445566' } });
    },
    { w: W, h: H },
  );
  await expect(page.locator('[data-slot="layers"]').getByRole('option')).toHaveCount(2);
}

/** Document data and every buffer as serialisable arrays. */
async function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const state = store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId!]!;
    return {
      width: entry.doc.width,
      height: entry.doc.height,
      ppi: entry.doc.ppi,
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

function flatten(layers: readonly Layer[]): PixelLayer[] {
  return layers.flatMap((layer) =>
    layer.kind === 'pixel' ? [layer] : layer.kind === 'group' ? flatten(layer.children) : [],
  );
}

/** Inverse destination→source map of a layer scaled with the document (pixel-centre convention). */
function scaledInverse(
  sx: number,
  sy: number,
  srcOffsetX: number,
  srcOffsetY: number,
  dstOffsetX: number,
  dstOffsetY: number,
): Mat3 {
  const inverse = invertMat3(scaleMap(sx, sy));
  return [
    inverse[0],
    inverse[1],
    inverse[2],
    inverse[3],
    inverse[4],
    inverse[5],
    inverse[6] + dstOffsetX / sx - srcOffsetX,
    inverse[7] + dstOffsetY / sy - srcOffsetY,
    1,
  ];
}

/** Expected one-layer output, including the independently rounded layer edges. */
function expectedLayer(
  source: readonly number[],
  layer: { width: number; height: number; offsetX: number; offsetY: number },
  scaleX: number,
  scaleY: number,
  method: ResampleMethod,
) {
  const x0 = Math.round(layer.offsetX * scaleX);
  const y0 = Math.round(layer.offsetY * scaleY);
  const width = Math.max(1, Math.round((layer.offsetX + layer.width) * scaleX) - x0);
  const height = Math.max(1, Math.round((layer.offsetY + layer.height) * scaleY) - y0);
  const pixels = resample(
    new Uint8ClampedArray(source),
    layer.width,
    layer.height,
    width,
    height,
    scaledInverse(scaleX, scaleY, layer.offsetX, layer.offsetY, x0, y0),
    method,
  );
  return { pixels: Array.from(pixels), width, height, offsetX: x0, offsetY: y0 };
}

/** Indices more than `tolerance` apart; colour under transparent alpha is ignored. */
function mismatches(
  actual: readonly number[],
  expected: readonly number[],
  channels: 1 | 4,
  tolerance = TOLERANCE,
): string[] {
  if (actual.length !== expected.length) {
    return [`length ${actual.length} vs expected ${expected.length}`];
  }
  const bad: string[] = [];
  for (let i = 0; i < actual.length; i++) {
    const alpha = i - (i % channels) + 3;
    const transparent =
      channels === 4 && i % 4 !== 3 && (actual[alpha] === 0 || expected[alpha] === 0);
    if (!transparent && Math.abs((actual[i] ?? 0) - (expected[i] ?? 0)) > tolerance) {
      bad.push(`${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
  return bad.slice(0, 20);
}

/** GPU composite and CPU-reference composite of the active document. */
async function composites(page: Page): Promise<{ gpu: number[]; cpu: number[] }> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as Modules['store'];
    const { Renderer } = (await import('/src/render/renderer.ts' as string)) as Modules['renderer'];
    const reference = (await import(
      '/src/core/compositing/reference.ts' as string
    )) as Modules['reference'];
    const state = store.getAppStore().getState();
    const doc = state.documents[state.activeDocumentId!]!.doc;
    const renderer = new Renderer({ passes: [] });
    try {
      renderer.attach(document.createElement('canvas'));
      renderer.setDocument(doc, state.bufferStore);
      return {
        gpu: Array.from(renderer.readComposite()),
        cpu: Array.from(reference.compositeDocument(doc, state.bufferStore).toStraightRgba8()),
      };
    } finally {
      renderer.dispose();
    }
  });
}

function selectionReference(
  source: readonly number[],
  width: number,
  height: number,
  outW: number,
  outH: number,
  inverse: Mat3,
  method: ResampleMethod,
) {
  const alpha = resampleAlpha(new Uint8Array(source), width, height, outW, outH, inverse, method);
  return { alpha: Array.from(alpha), bounds: computeBounds(alpha, outW, outH) };
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test('Image Size resamples pixels, masks and the selection like the reference resampler', async ({
  page,
}) => {
  const before = await snapshot(page);
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Image', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Image Size…' }).click();
  const dialog = page.locator('[data-dialog-id="image-size"]');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('image-size-current')).toHaveText('12 × 9 PX');

  await dialog.getByRole('button', { name: 'Percent' }).click();
  await page.getByTestId('image-size-width').fill('150');
  await expect(page.getByTestId('image-size-height')).toHaveValue('150');
  await page.getByTestId('image-size-method').click();
  await page.getByRole('option', { name: 'Bilinear' }).click();
  const ppi = page.getByTestId('image-size-ppi').locator('input');
  await ppi.fill('144');
  await ppi.press('Enter');
  await dialog.locator('[data-dialog-primary]').click();
  await expect(dialog).toHaveCount(0);

  const after = await snapshot(page);
  expect([after.width, after.height, after.ppi]).toEqual([OUT_W, OUT_H, 144]);
  expect(after.undo).toBe('Image Size');
  expect(after.guides).toEqual([
    { id: 'gx', axis: 'x', position: 6 },
    { id: 'gy', axis: 'y', position: 28 / 3 },
  ]);

  const sx = OUT_W / W;
  const sy = OUT_H / H;
  const beforeLayers = flatten(before.layers as Layer[]);
  const afterLayers = flatten(after.layers as Layer[]);
  for (const id of ['base', 'patch']) {
    const sourceLayer = beforeLayers.find((layer) => layer.id === id)!;
    const scaled = expectedLayer(before.buffers[`buf-${id}`]!, sourceLayer, sx, sy, 'bilinear');
    const output = afterLayers.find((layer) => layer.id === id)!;
    expect(output).toMatchObject({
      width: scaled.width,
      height: scaled.height,
      offsetX: scaled.offsetX,
      offsetY: scaled.offsetY,
    });
    expect(mismatches(after.buffers[`buf-${id}`]!, scaled.pixels, 4)).toEqual([]);
  }

  const inverse = invertMat3(scaleMap(sx, sy));
  const expectedMask = resampleAlpha(
    new Uint8Array(before.buffers['mask-base']!),
    W,
    H,
    OUT_W,
    OUT_H,
    inverse,
    'bilinear',
  );
  expect(mismatches(after.buffers['mask-base']!, Array.from(expectedMask), 1)).toEqual([]);
  const expectedSelection = selectionReference(
    before.selection!.alpha,
    W,
    H,
    OUT_W,
    OUT_H,
    inverse,
    'bilinear',
  );
  expect(mismatches(after.selection!.alpha, expectedSelection.alpha, 1)).toEqual([]);
  expect(after.selection!.bounds).toEqual(expectedSelection.bounds);

  const both = await composites(page);
  expect(mismatches(both.gpu, both.cpu, 4)).toEqual([]);

  await page.keyboard.press('Control+z');
  await expect.poll(() => snapshot(page)).toEqual(before);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => snapshot(page)).toEqual(after);
});

test('Canvas Size applies a relative size, anchor and extension colour, then undoes exactly', async ({
  page,
}) => {
  const before = await snapshot(page);
  await page.keyboard.press('Control+Alt+c');
  const dialog = page.locator('[data-dialog-id="canvas-size"]');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('canvas-size-current')).toHaveText('12 × 9 PX');

  await page.getByTestId('canvas-size-relative').click();
  await page.getByTestId('canvas-size-width').fill('-20');
  await expect(dialog.getByRole('alert')).toContainText('INVALID WIDTH');
  await expect(dialog.locator('[data-dialog-primary]')).toBeDisabled();
  await page.getByTestId('canvas-size-width').fill('4');
  await page.getByTestId('canvas-size-height').fill('2');
  await page.getByTestId('canvas-anchor-bottom-right').click();
  await page.getByTestId('canvas-size-extension').click();
  await page.getByRole('option', { name: 'Foreground Colour' }).click();
  await dialog.locator('[data-dialog-primary]').click();
  await expect(dialog).toHaveCount(0);

  const after = await snapshot(page);
  expect([after.width, after.height]).toEqual([16, 11]);
  expect(after.undo).toBe('Canvas Size');

  // Bottom-right anchor: the old 12×9 canvas sits at (4, 2); the foreground extension is #112233.
  const expectedBase = new Array(16 * 11 * 4);
  for (let i = 0; i < expectedBase.length; i += 4) expectedBase.splice(i, 4, 17, 34, 51, 255);
  const oldBase = before.buffers['buf-base']!;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      for (let c = 0; c < 4; c++) {
        expectedBase[((y + 2) * 16 + x + 4) * 4 + c] = oldBase[(y * W + x) * 4 + c]!;
      }
    }
  }
  expect(after.buffers['buf-base']).toEqual(expectedBase);
  const layers = flatten(after.layers as Layer[]);
  expect(layers.find((layer) => layer.id === 'base')).toMatchObject({
    width: 16,
    height: 11,
    offsetX: 0,
    offsetY: 0,
  });
  expect(layers.find((layer) => layer.id === 'patch')).toMatchObject({ offsetX: 2, offsetY: 5 });
  expect(after.buffers['buf-patch']).toEqual(before.buffers['buf-patch']);
  expect(after.guides).toEqual([
    { id: 'gx', axis: 'x', position: 8 },
    { id: 'gy', axis: 'y', position: 8 },
  ]);
  expect(after.selection!.bounds).toEqual({ x: 6, y: 4, width: 6, height: 5 });

  const both = await composites(page);
  expect(mismatches(both.gpu, both.cpu, 4)).toEqual([]);

  await page.keyboard.press('Control+z');
  await expect.poll(() => snapshot(page)).toEqual(before);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => snapshot(page)).toEqual(after);
});
