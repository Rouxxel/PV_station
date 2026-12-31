import { expect, type Page } from '@playwright/test';
import { sourceFrames, ticksPerSecond, type Fixture } from './workloads';

export function preview(page: Page) {
  return page.getByRole('region', { name: 'Preview', exact: true });
}

export async function createProject(page: Page, fixture: Fixture) {
  await page.keyboard.press('Control+n');
  const dialog = page.getByRole('dialog', { name: 'New Document' });
  await dialog
    .getByRole('group', { name: 'Start in' })
    .getByRole('button', { name: 'Video' })
    .click();
  await dialog
    .getByRole('group', { name: 'Preset' })
    .getByRole('button', {
      name: fixture.width + ' \u00d7 ' + fixture.height + ' (16:9)',
      exact: true,
    })
    .click();
  await dialog.getByLabel('Name', { exact: true }).fill(fixture.name);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('tab', { name: fixture.name, exact: true })).toBeVisible();
}

export async function importBrowserDouble(page: Page, fixture: Fixture) {
  await page.evaluate(
    async ({ fixture, sourceFrames, ticksPerSecond }) => {
      const native = (await import(
        '/src/io/native.ts' as string
      )) as typeof import('../../../src/io/native');
      const path = '/preview-benchmark/' + fixture.name + '.mp4';
      native.setDialogResponder(() => path);
      native.setMediaProbeResponder(async () => {
        await native.writeFileAtomic(path, new Uint8Array(0));
        return {
          audio: null,
          video: {
            width: fixture.width,
            height: fixture.height,
            rotation: 0,
            frameRateNumerator: 30,
            frameRateDenominator: 1,
            timing: {
              count: sourceFrames,
              first100ns: 0,
              last100ns: Math.floor(((sourceFrames - 1) * ticksPerSecond) / 30),
              end100ns: (sourceFrames * ticksPerSecond) / 30,
              variableCadence: false,
            },
          },
        };
      });
      const width = 768;
      const height = 432;
      const buffer = new ArrayBuffer(32 + (width * height * 3) / 2);
      const header = new DataView(buffer);
      header.setUint16(16, width, true);
      header.setUint16(18, height, true);
      header.setUint16(20, fixture.width, true);
      header.setUint16(22, fixture.height, true);
      new Uint8Array(buffer).set([2, 1, 7], 26);
      new Uint8Array(buffer).fill(128, 32);
      native.setVideoPreviewResponder(async (_path, tick, signal) => {
        signal.throwIfAborted();
        const start = Math.floor(tick.numerator / tick.denominator);
        header.setBigInt64(0, BigInt(start), true);
        header.setBigInt64(8, BigInt(start + Math.floor(ticksPerSecond / 30)), true);
        return buffer.slice(0);
      });
    },
    { fixture, sourceFrames, ticksPerSecond },
  );
}

export async function openSource(page: Page, fixture: Fixture, packaged: boolean) {
  const button = page.getByRole('button', {
    name: 'Preview ' + fixture.name + '.mp4',
    exact: true,
  });
  if (packaged)
    console.log('Choose the generated ' + fixture.name + '.mp4 in the Windows file picker.');
  await page.getByRole('button', { name: 'Import Media' }).click();
  await button.waitFor({ timeout: packaged ? 120_000 : 10_000 });
  const clicked = performance.now();
  await button.click();
  const firstFrame = preview(page).locator('canvas[data-presentation-tick="0"]');
  const failure = preview(page).getByRole('alert');
  await firstFrame.or(failure).first().waitFor({ timeout: 10_000 });
  const wallMs = performance.now() - clicked;
  await expect(preview(page).getByRole('slider')).toHaveAttribute('max', String(sourceFrames - 1));
  if (await firstFrame.isVisible()) return { wallMs, error: null };
  if (!packaged) throw new Error('The browser decoder double failed its first source frame.');
  return { wallMs: null, error: await failure.innerText() };
}
