import { expect, test, type Page } from '@playwright/test';

async function openExport(page: Page) {
  await page.goto('/');
  await page.evaluate(async () => {
    const { newDocument, enableTimeline } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    const native = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    newDocument({ name: 'Quick Export', width: 1920, height: 1080, background: 'transparent' });
    enableTimeline();
    const path = '/local/clip.mp4';
    await native.writeFileAtomic(path, new Uint8Array([1]));
    native.setDialogResponder(() => path);
    const timing = {
      first100ns: 2_000_000,
      last100ns: 21_666_666,
      end100ns: 22_000_000,
      count: 60,
      variableCadence: false,
    };
    native.setMediaProbeResponder(async () => ({
      video: {
        width: 1920,
        height: 1080,
        rotation: 0,
        frameRateNumerator: 30,
        frameRateDenominator: 1,
        timing,
      },
      audio: { channels: 2, sampleRate: 48_000, timing },
    }));
  });
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' })
    .click();
  await page.getByRole('button', { name: 'Import Media' }).click();
  await page.getByRole('button', { name: 'Preview clip.mp4' }).click();
  await page.getByRole('button', { name: 'Add to Timeline' }).click();
  await page.getByRole('button', { name: 'Export MP4', exact: true }).click();
  return page.getByRole('dialog', { name: 'Export MP4' });
}

test('estimates the selected preset and exports the edited frame interval', async ({ page }) => {
  const dialog = await openExport(page);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('spinbutton', { name: 'In frame' }).fill('4');
  await page.getByRole('spinbutton', { name: 'Out frame (exclusive)' }).fill('30');
  await page.getByRole('button', { name: 'Apply Trim' }).click();
  await page.getByRole('button', { name: 'Export MP4', exact: true }).click();
  await expect(dialog.getByLabel('Duration')).toHaveText('1.00 s');
  await expect(dialog.getByLabel('Estimated size')).toHaveText('1.0 MB');
  await dialog.getByRole('button', { name: 'High' }).click();
  await expect(dialog.getByLabel('Estimated size')).toHaveText('1.5 MB');

  await page.evaluate(async () => {
    const module = (await import(
      '/src/io/videoExport.ts' as string
    )) as typeof import('../../src/io/videoExport');
    module.setVideoExportResponder(async (request, _signal, progress) => {
      document.documentElement.dataset.exportRequest = JSON.stringify(request);
      progress({ completedFrames: 12 });
      await new Promise<void>((resolve) =>
        document.addEventListener('finish-export', () => resolve(), { once: true }),
      );
    });
  });
  await dialog.getByRole('button', { name: 'Export…' }).click();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '12');
  const request = await page.locator('html').getAttribute('data-export-request');
  expect(JSON.parse(request!)).toMatchObject({
    quality: 'high',
    plan: {
      width: 1920,
      height: 1080,
      frameCount: 30,
      hasAudio: true,
      sourcePath: '/local/clip.mp4',
      spans: [
        {
          startFrame: 4,
          endFrame: 30,
          sourceTick: { numerator: 10_000_000, denominator: 3 },
        },
      ],
    },
  });
  await page.evaluate(() => document.dispatchEvent(new Event('finish-export')));
  await expect(dialog.getByText('MP4 exported.', { exact: true })).toBeVisible();
});

test('cancels an in-flight export and surfaces a failed retry', async ({ page }) => {
  const dialog = await openExport(page);
  await page.evaluate(async () => {
    const module = (await import(
      '/src/io/videoExport.ts' as string
    )) as typeof import('../../src/io/videoExport');
    let calls = 0;
    module.setVideoExportResponder(async (_request, signal, progress) => {
      if (calls++ > 0) throw new Error('Cannot write to the export folder.');
      progress({ completedFrames: 7 });
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    });
  });
  const start = dialog.getByRole('button', { name: 'Export…' });
  await start.click();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '7');
  await dialog.getByRole('button', { name: 'Cancel export' }).click();
  await expect(start).toBeEnabled();
  await expect(dialog.getByRole('progressbar')).toHaveCount(0);
  await start.click();
  await expect(dialog.getByRole('alert')).toHaveText('Cannot write to the export folder.');
});
