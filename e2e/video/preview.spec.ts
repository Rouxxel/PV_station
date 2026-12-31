import { expect, test, type Page } from '@playwright/test';
import type { MediaProbeReport } from '../../src/io/native';

test.use({ viewport: { width: 1280, height: 800 } });

interface Fixture {
  name: string;
  report: MediaProbeReport;
  frames: { startTick: number; endTick: number }[];
  hold?: number[];
}

function project(page: Page, name: string) {
  return page.evaluate(async (name) => {
    const { newDocument, enableTimeline } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    newDocument({ name, width: 3840, height: 2160, background: 'transparent' });
    enableTimeline();
  }, name);
}

async function importFixture(page: Page, fixture: Fixture) {
  await page.evaluate(async ({ name, report }) => {
    const native = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    const path = '/preview-fixture/' + name;
    native.setDialogResponder(() => path);
    native.setMediaProbeResponder(async () => {
      await native.writeFileAtomic(path, new Uint8Array(0));
      return report;
    });
  }, fixture);
  await page.getByRole('button', { name: 'Import Media' }).click();
  await expect(page.getByRole('button', { name: 'Preview ' + fixture.name })).toBeVisible();
}

async function setDecoder(page: Page, fixtures: Fixture[]) {
  await page.evaluate(async (fixtures) => {
    const { setVideoPreviewResponder } = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    const { selectPresentationFrame } = (await import(
      '/src/core/video/timeline.ts' as string
    )) as typeof import('../../src/core/video/timeline');
    const root = document.documentElement;
    root.dataset.fixtureSeeks = '';
    // Browser double for the binary native response. Packaged CI runs the real Windows decoder.
    setVideoPreviewResponder(async (path, tick, signal) => {
      const fixture = fixtures.find(({ name }) => path.endsWith('/' + name));
      if (!fixture) throw new Error('Unexpected file in preview fixture');
      const selected = selectPresentationFrame(fixture.frames, tick);
      root.dataset.fixtureSeeks += `|${fixture.name}:${tick.numerator}/${tick.denominator}`;
      if (!selected) return new ArrayBuffer(0);
      if (fixture.hold?.includes(selected.startTick)) {
        signal.addEventListener(
          'abort',
          () => {
            root.dataset.fixtureCancelled = 'true';
          },
          { once: true },
        );
        // Deliberately return a late result even after cancellation.
        await new Promise<void>((resolve) => {
          window.addEventListener('release-preview-fixture', () => resolve(), { once: true });
        });
      }
      const width = 4;
      const height = 2;
      const bytes = new ArrayBuffer(32 + 12);
      const header = new DataView(bytes);
      header.setBigInt64(0, BigInt(selected.startTick), true);
      header.setBigInt64(8, BigInt(selected.endTick), true);
      header.setUint16(16, width, true);
      header.setUint16(18, height, true);
      header.setUint16(20, fixture.report.video!.width, true);
      header.setUint16(22, fixture.report.video!.height, true);
      header.setUint16(24, fixture.report.video!.rotation, true);
      new Uint8Array(bytes).set([2, 1, 7], 26);
      new Uint8Array(bytes).set([235, 235, 16, 16, 235, 235, 16, 16, 128, 128, 128, 128], 32);
      return bytes;
    });
  }, fixtures);
}

const sixty: Fixture = {
  name: 'Portrait 60 fps.mp4',
  report: {
    video: {
      width: 3840,
      height: 2160,
      rotation: 270,
      frameRateNumerator: 60,
      frameRateDenominator: 1,
      timing: {
        count: 8,
        first100ns: 0,
        last100ns: 1_166_666,
        end100ns: 1_333_333,
        variableCadence: false,
      },
    },
    audio: null,
  },
  frames: Array.from({ length: 8 }, (_, i) => ({
    startTick: Math.floor((i * 10_000_000) / 60),
    endTick: Math.floor(((i + 1) * 10_000_000) / 60),
  })),
};

const vfr: Fixture = {
  name: 'VFR.mp4',
  report: {
    video: {
      width: 1920,
      height: 1080,
      rotation: 0,
      frameRateNumerator: 30,
      frameRateDenominator: 1,
      timing: {
        count: 3,
        first100ns: -500_000,
        last100ns: 300_000,
        end100ns: 600_000,
        variableCadence: true,
      },
    },
    audio: null,
  },
  frames: [
    { startTick: -500_000, endTick: -400_000 },
    { startTick: -166_667, endTick: -100_000 },
    { startTick: 300_000, endTick: 600_000 },
  ],
};

const preview = (page: Page) => page.getByRole('region', { name: 'Preview', exact: true });
const next = (page: Page) => preview(page).getByRole('button', { name: 'Next Frame' });
const previous = (page: Page) => preview(page).getByRole('button', { name: 'Previous Frame' });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await project(page, '4K30 Preview');
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' })
    .click();
});

test('steps over 60 fps source frames and rotates before centering on 4K30', async ({ page }) => {
  await setDecoder(page, [sixty]);
  await importFixture(page, sixty);
  await page.getByRole('button', { name: 'Preview ' + sixty.name }).click();
  const canvas = preview(page).getByRole('img');
  await expect(canvas).toHaveAttribute('data-presentation-tick', '0');
  await expect(previous(page)).toBeDisabled();
  await next(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-tick', '333333');
  await next(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-tick', '666666');
  await previous(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-tick', '333333');
  const samples = await canvas.evaluate((element: HTMLCanvasElement) => {
    const { width, height } = element;
    const context = element.getContext('2d')!;
    return {
      raster: [width, height],
      lumaAt: [
        [0.1, 0.25],
        [0.5, 0.25],
        [0.5, 0.75],
        [0.9, 0.75],
      ].map(
        ([x, y]) =>
          context.getImageData(Math.floor(width * x!), Math.floor(height * y!), 1, 1).data[0],
      ),
    };
  });
  expect(samples.raster).toEqual([768, 432]);
  // Stored left is bright. A clockwise 270° rotation moves it to the bottom.
  expect(samples.lumaAt).toEqual([0, 0, 255, 0]);
});

test('uses exact signed VFR timestamps, displays gaps, and clamps the step controls', async ({
  page,
}) => {
  await setDecoder(page, [vfr]);
  await importFixture(page, vfr);
  await page.getByRole('button', { name: 'Preview ' + vfr.name }).click();
  const canvas = preview(page).getByRole('img');
  await expect(canvas).toHaveAttribute('data-presentation-tick', '-500000');
  await next(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-tick', '-166667');
  await expect(page.locator('html')).toHaveAttribute('data-fixture-seeks', /:-500000\/3$/);
  await next(page).click();
  await expect(preview(page).getByRole('status')).toHaveText('No source frame');
  await expect(canvas).toBeHidden();
  await next(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-tick', '300000');
  await expect(next(page)).toBeDisabled();
  await previous(page).click();
  await expect(preview(page).getByRole('status')).toHaveText('No source frame');
});

test('coalesces seeks and discards late frames when the selected source or tab changes', async ({
  page,
}) => {
  await setDecoder(page, [
    { ...sixty, hold: [333_333] },
    { ...vfr, hold: [-500_000] },
  ]);
  await importFixture(page, sixty);
  await importFixture(page, vfr);
  const slow = page.getByRole('button', { name: 'Preview ' + sixty.name });
  await slow.click();
  await expect(preview(page).getByRole('img')).toHaveAttribute('data-presentation-tick', '0');
  await next(page).click();
  await expect(page.locator('html')).toHaveAttribute('data-fixture-seeks', /:1000000\/3$/);
  await next(page).click();
  await next(page).click();
  await expect(preview(page).getByText('Frame 4 of 4')).toBeVisible();
  await expect(preview(page).getByRole('img')).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-fixture-cancelled', 'true');
  await page.evaluate(() => window.dispatchEvent(new Event('release-preview-fixture')));
  await expect(preview(page).getByRole('img')).toHaveAttribute('data-presentation-tick', '1000000');
  await expect(page.locator('html')).toHaveAttribute(
    'data-fixture-seeks',
    /:1000000\/3\|[^|]+:1000000\/1$/,
  );

  await page.getByRole('button', { name: 'Preview ' + vfr.name }).click();
  await expect(page.locator('html')).toHaveAttribute('data-fixture-seeks', /VFR\.mp4:-500000\/1$/);
  await slow.click();
  await project(page, 'Second Project');
  await page.evaluate(() => window.dispatchEvent(new Event('release-preview-fixture')));
  const video = page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' });
  if ((await video.getAttribute('aria-pressed')) !== 'true') await video.click();
  await expect(preview(page).getByText('Select a video in the Media Bin')).toBeVisible();
  await expect(preview(page).getByRole('img')).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-fixture-seeks', /VFR\.mp4:-500000\/1$/);
});
