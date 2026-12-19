import { expect, test, type Page } from '@playwright/test';

// The page imports the app's own modules from the dev server (same instances the app uses).
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');
type ViewportModule = typeof import('../../src/core/geometry/viewport.ts');
type Viewport = import('../../src/core/geometry/viewport.ts').Viewport;

type Orientation = 'top' | 'left';

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
});

async function openMeasured(page: Page, width: number, height: number): Promise<string> {
  const id = await page.evaluate(
    async ({ w, h }) => {
      const documents = (await import(
        '/src/state/actions/documents.ts' as string
      )) as DocumentsModule;
      return documents.newDocument({ width: w, height: h, background: 'white' });
    },
    { w: width, h: height },
  );
  await expect
    .poll(() =>
      page.evaluate(async (docId) => {
        const state = (await import(
          '/src/app/canvas/viewportState.ts' as string
        )) as ViewportStateModule;
        return state.getViewport(docId) !== undefined;
      }, id),
    )
    .toBe(true);
  return id;
}

async function rulersVisible(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    return store.getAppStore().getState().ui.rulers;
  });
}

async function showRulers(page: Page) {
  if (!(await rulersVisible(page))) await page.keyboard.press('Control+r');
  await expect(page.locator('[data-slot="ruler-top-surface"]')).toBeVisible();
  await expect(page.locator('[data-slot="ruler-left-surface"]')).toBeVisible();
}

/** Sets the zoom and the device-px pan of the document's view. */
async function setView(page: Page, id: string, zoom: number, panX: number, panY: number) {
  await page.evaluate(
    async ({ docId, z, x, y }) => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const current = state.getViewport(docId)!;
      state.setViewport(docId, Object.freeze({ ...current, zoom: z, panX: x, panY: y }));
    },
    { docId: id, z: zoom, x: panX, y: panY },
  );
}

interface ZeroMeasurement {
  /** Where `docToScreen(0, 0)` lands, in ruler device px along the ruler. */
  expected: number;
  /** Device px positions of every full-depth (major) tick drawn on the ruler. */
  majors: number[];
}

/** Reads a ruler's pixels back and finds its full-depth ticks next to the expected origin. */
async function measureZero(page: Page, id: string, orientation: Orientation) {
  return page.evaluate(
    async ({ docId, side }): Promise<ZeroMeasurement> => {
      const state = (await import(
        '/src/app/canvas/viewportState.ts' as string
      )) as ViewportStateModule;
      const geometry = (await import('/src/core/geometry/viewport.ts' as string)) as ViewportModule;
      const viewport: Viewport = state.getViewport(docId)!;
      const ruler = document.querySelector<HTMLCanvasElement>(
        `[data-slot="ruler-${side}-surface"]`,
      )!;
      const surface = document.querySelector('[data-slot="canvas-surface"]')!;
      const rulerRect = ruler.getBoundingClientRect();
      const surfaceRect = surface.getBoundingClientRect();
      const dpr = ruler.width / ruler.clientWidth;
      const origin = geometry.docToScreen(viewport, { x: 0, y: 0 });
      const top = side === 'top';
      const expected = top
        ? (surfaceRect.left - rulerRect.left + origin.x) * dpr
        : (surfaceRect.top - rulerRect.top + origin.y) * dpr;

      const { width, height } = ruler;
      const data = ruler.getContext('2d')!.getImageData(0, 0, width, height).data;
      const alpha = (x: number, y: number) => data[(y * width + x) * 4 + 3]!;
      const majors: number[] = [];
      const length = top ? width : height;
      for (let p = 0; p < length; p++) {
        const full = top
          ? alpha(p, 0) > 0 && alpha(p, height - 1) > 0
          : alpha(0, p) > 0 && alpha(width - 1, p) > 0;
        if (full) majors.push(p);
      }
      return { expected, majors };
    },
    { docId: id, side: orientation },
  );
}

/** Distance from the expected origin to the nearest drawn major tick, in device px. */
function zeroError({ expected, majors }: ZeroMeasurement): number {
  return majors.reduce((best, p) => Math.min(best, Math.abs(p - expected)), Infinity);
}

for (const scale of [1, 2]) {
  test.describe(`at DPR ${scale}`, () => {
    test.use({ deviceScaleFactor: scale });

    test('ruler zero aligns with the document origin at 25 %, 100 % and 400 %', async ({
      page,
    }) => {
      const id = await openMeasured(page, 400, 300);
      await showRulers(page);
      for (const zoom of [0.25, 1, 4]) {
        // Origin well inside the view, on a pan that is not a multiple of the tick step.
        await setView(page, id, zoom, 173 * scale, 91 * scale);
        for (const side of ['top', 'left'] as const) {
          await expect
            .poll(async () => zeroError(await measureZero(page, id, side)), {
              message: `${side} ruler zero at zoom ${zoom}`,
            })
            .toBeLessThanOrEqual(1);
        }
      }
    });
  });
}

test('Ctrl+R toggles the rulers and the View menu check state', async ({ page }) => {
  const top = page.locator('[data-slot="ruler-top"]');
  const left = page.locator('[data-slot="ruler-left"]');
  await expect(top).toHaveAttribute('data-visible', 'false');
  await expect(left).toHaveAttribute('data-visible', 'false');
  await expect(page.locator('[data-slot="ruler-top-surface"]')).toHaveCount(0);

  const checkState = async () => {
    await page.getByRole('menuitem', { name: 'View' }).click();
    const value = await page
      .getByRole('menuitemcheckbox', { name: 'Rulers' })
      .getAttribute('aria-checked');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    return value;
  };
  expect(await checkState()).toBe('false');

  await page.keyboard.press('Control+r');
  await expect(top).toHaveAttribute('data-visible', 'true');
  await expect(left).toHaveAttribute('data-visible', 'true');
  await expect(page.locator('[data-slot="ruler-top-surface"]')).toBeVisible();
  expect(await checkState()).toBe('true');

  await page.keyboard.press('Control+r');
  await expect(top).toHaveAttribute('data-visible', 'false');
  expect(await checkState()).toBe('false');

  // The menu item toggles too.
  await page.getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Rulers' }).click();
  await expect(top).toHaveAttribute('data-visible', 'true');
});

test('rulers stay blank without a document', async ({ page }) => {
  await showRulers(page);
  const drawn = await page.evaluate(() =>
    (['top', 'left'] as const).map((side) => {
      const ruler = document.querySelector<HTMLCanvasElement>(
        `[data-slot="ruler-${side}-surface"]`,
      )!;
      const data = ruler.getContext('2d')!.getImageData(0, 0, ruler.width, ruler.height).data;
      return data.some((value, index) => index % 4 === 3 && value > 0);
    }),
  );
  expect(drawn).toEqual([false, false]);
});

test('a hairline marker follows the pointer over the canvas', async ({ page }) => {
  await openMeasured(page, 400, 300);
  await showRulers(page);
  const box = await page.locator('[data-slot="canvas-surface"]').boundingBox();
  if (!box) throw new Error('canvas not laid out');
  // Odd offsets so the marker does not sit on a tick.
  const point = { x: Math.round(box.x + 333), y: Math.round(box.y + 217) };
  await page.mouse.move(point.x, point.y);

  const markerAt = (side: Orientation) =>
    page.evaluate(
      ({ s, client }) => {
        const ruler = document.querySelector<HTMLCanvasElement>(
          `[data-slot="ruler-${s}-surface"]`,
        )!;
        const rect = ruler.getBoundingClientRect();
        const p = s === 'top' ? client.x - rect.left : client.y - rect.top;
        const x = s === 'top' ? p : 0;
        const y = s === 'top' ? 0 : p;
        // Topmost (or leftmost) pixel at the pointer: only major ticks and the marker reach it.
        return Array.from(ruler.getContext('2d')!.getImageData(x, y, 1, 1).data);
      },
      { s: side, client: point },
    );
  const text1 = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.color = 'var(--text-1)';
    document.body.append(probe);
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(probe).color)!;
    probe.remove();
    return [Number(match[1]), Number(match[2]), Number(match[3]), 255];
  });
  await expect.poll(() => markerAt('top')).toEqual(text1);
  await expect.poll(() => markerAt('left')).toEqual(text1);

  // Leaving the canvas removes the marker.
  await page.mouse.move(5, 5);
  await expect.poll(async () => (await markerAt('top'))[3]).toBe(0);
});
