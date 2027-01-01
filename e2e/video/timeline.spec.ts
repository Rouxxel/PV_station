import { expect, test, type Page } from '@playwright/test';
import type { MediaProbeReport } from '../../src/io/native';

test.use({ viewport: { width: 1280, height: 900 } });

const timing = {
  first100ns: 0,
  last100ns: 19_666_666,
  end100ns: 20_000_000,
  count: 60,
  variableCadence: false,
};

async function startProject(page: Page) {
  await page.goto('/');
  await page.evaluate(async () => {
    const { newDocument, enableTimeline } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    const { setVideoPreviewResponder } = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    newDocument({ name: 'Composition Test', width: 120, height: 120, background: 'white' });
    enableTimeline();
    setVideoPreviewResponder(async (path, tick) => {
      const upper = path.endsWith('/upper.mp4');
      const width = 4;
      const height = upper ? 2 : 4;
      const pixels = width * height;
      const frame = Math.floor((tick.numerator * 30) / (tick.denominator * 10_000_000));
      const bytes = new ArrayBuffer(32 + (pixels * 3) / 2);
      const header = new DataView(bytes);
      header.setBigInt64(0, BigInt(Math.floor((frame * 10_000_000) / 30)), true);
      header.setBigInt64(8, BigInt(Math.ceil(((frame + 1) * 10_000_000) / 30)), true);
      header.setUint16(16, width, true);
      header.setUint16(18, height, true);
      header.setUint16(20, width, true);
      header.setUint16(22, height, true);
      const data = new Uint8Array(bytes);
      data.set([2, 1, 7], 26);
      data.fill(upper ? 235 : 96, 32, 32 + pixels);
      data.fill(128, 32 + pixels);
      return bytes;
    });
  });
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' })
    .click();
}

async function importMedia(
  page: Page,
  name: string,
  videoSize?: { width: number; height: number },
) {
  const report: MediaProbeReport = videoSize
    ? {
        video: {
          ...videoSize,
          rotation: 0,
          frameRateNumerator: 30,
          frameRateDenominator: 1,
          timing,
        },
        audio: null,
      }
    : { video: null, audio: { channels: 2, sampleRate: 48_000, timing } };
  await page.evaluate(
    async ({ name, report }) => {
      const native = (await import(
        '/src/io/native.ts' as string
      )) as typeof import('../../src/io/native');
      const path = '/clips/' + name;
      await native.writeFileAtomic(path, new Uint8Array(0));
      native.setDialogResponder(() => path);
      native.setMediaProbeResponder(async () => report);
    },
    { name, report },
  );
  const media = page.getByRole('region', { name: 'Media', exact: true });
  await media.getByRole('button', { name: 'Import Media' }).click();
  await expect(media.getByRole('button', { name: 'Relink ' + name })).toBeVisible();
}

const timelineOf = (page: Page) => page.getByRole('region', { name: 'Timeline', exact: true });
const trackOf = (page: Page, name: string) =>
  timelineOf(page).getByRole('group', { name, exact: true });

async function addClip(page: Page, track: string, fileName: string) {
  await timelineOf(page)
    .getByRole('combobox', { name: 'Media', exact: true })
    .selectOption({ label: fileName });
  await trackOf(page, track)
    .getByRole('button', { name: 'Add clip to ' + track })
    .click();
  return trackOf(page, track).getByRole('button', { name: fileName, exact: true });
}

async function planPaths(page: Page, frame: number) {
  return page.evaluate(async (frame) => {
    const [{ getAppStore }, { buildCompositionPlan, evaluateCompositionFrame }] = await Promise.all(
      [
        import('/src/state/store.ts' as string) as Promise<typeof import('../../src/state/store')>,
        import('/src/core/video/evaluate.ts' as string) as Promise<
          typeof import('../../src/core/video/evaluate')
        >,
      ],
    );
    const { documents, activeDocumentId } = getAppStore().getState();
    const plan = buildCompositionPlan(documents[activeDocumentId!]!.doc.timeline!);
    const sample = evaluateCompositionFrame(plan, frame);
    return {
      visual: plan.visual.map(({ source }) => source.path),
      audible: sample.audio.map(({ source }) => source.path),
    };
  }, frame);
}

async function startOf(page: Page, track: string, name: string) {
  return trackOf(page, track)
    .getByRole('button', { name, exact: true })
    .evaluate((button) => Number(button.closest<HTMLElement>('[data-start]')?.dataset.start));
}

test('composites upper video over a lower one and drops hidden tracks from the shared plan', async ({
  page,
}) => {
  await startProject(page);
  await importMedia(page, 'lower.mp4', { width: 4, height: 4 });
  await importMedia(page, 'upper.mp4', { width: 4, height: 2 });
  const timeline = timelineOf(page);
  await timeline.getByRole('button', { name: 'Add Video Track' }).click();
  await timeline.getByRole('button', { name: 'Add Video Track' }).click();
  await addClip(page, 'Video 1', 'lower.mp4');
  await timeline.getByLabel('Playhead frame').fill('15');
  await addClip(page, 'Video 2', 'upper.mp4');
  const preview = page.getByRole('img', { name: 'Multitrack preview' });
  const sample = () =>
    preview.evaluate((node) => {
      const canvas = node as HTMLCanvasElement;
      const context = canvas.getContext('2d')!;
      return [context.getImageData(60, 60, 1, 1).data[0], context.getImageData(8, 8, 1, 1).data[0]];
    });
  await expect(preview).toHaveAttribute('data-timeline-frame', '15');
  await expect.poll(sample).toEqual([255, 93]);
  expect((await planPaths(page, 15)).visual).toEqual(['/clips/lower.mp4', '/clips/upper.mp4']);
  await timeline.getByLabel('Playhead frame').fill('14');
  await expect(preview).toHaveAttribute('data-timeline-frame', '14');
  await expect.poll(sample).toEqual([93, 93]);

  await timeline.getByLabel('Playhead frame').fill('15');
  await trackOf(page, 'Video 2').getByRole('button', { name: 'Hide Video 2' }).click();
  await expect(preview).toHaveAttribute('data-timeline-frame', '15');
  await expect.poll(sample).toEqual([93, 93]);
  expect((await planPaths(page, 15)).visual).toEqual(['/clips/lower.mp4']);
});

test('edits video and audio rows independently with zoom, snap, trim, split, lock and mute', async ({
  page,
}) => {
  await startProject(page);
  await importMedia(page, 'one.mp4', { width: 4, height: 4 });
  await importMedia(page, 'two.mp4', { width: 4, height: 4 });
  await importMedia(page, 'one.wav');
  await importMedia(page, 'two.wav');
  const timeline = timelineOf(page);
  for (const kind of ['Video', 'Video', 'Audio', 'Audio']) {
    await timeline.getByRole('button', { name: 'Add ' + kind + ' Track' }).click();
  }
  await addClip(page, 'Video 1', 'one.mp4');
  await addClip(page, 'Video 2', 'two.mp4');
  await addClip(page, 'Audio 1', 'one.wav');
  const sound = await addClip(page, 'Audio 2', 'two.wav');
  await timeline.getByRole('slider', { name: 'Zoom' }).press('ArrowRight');
  await timeline.getByLabel('Playhead frame').fill('10');
  await sound.scrollIntoViewIfNeeded();
  const bounds = (await sound.boundingBox())!;
  await page.mouse.move(bounds.x + 20, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 58, bounds.y + bounds.height / 2);
  await page.mouse.up();
  await expect.poll(() => startOf(page, 'Audio 2', 'two.wav')).toBe(10);
  expect(await startOf(page, 'Audio 1', 'one.wav')).toBe(0);
  expect(await startOf(page, 'Video 1', 'one.mp4')).toBe(0);

  const trim = trackOf(page, 'Video 2').getByRole('button', { name: 'Trim end of two.mp4' });
  await trim.scrollIntoViewIfNeeded();
  const edge = (await trim.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 - 40, edge.y + edge.height / 2);
  await page.mouse.up();
  await expect(trackOf(page, 'Video 2').locator('[data-end]')).toHaveAttribute('data-end', '50');
  await expect(trackOf(page, 'Video 1').locator('[data-end]')).toHaveAttribute('data-end', '60');
  await trackOf(page, 'Video 2').getByRole('button', { name: 'Lock Video 2' }).click();
  await expect(trim).toBeDisabled();
  await timeline.getByRole('button', { name: 'Split Selected' }).click();
  await expect(timeline.getByRole('alert')).toContainText('locked track');
  await expect(trackOf(page, 'Video 2').locator('[data-clip-id]')).toHaveCount(1);
  await trackOf(page, 'Video 2').getByRole('button', { name: 'Lock Video 2' }).click();
  await timeline.getByRole('button', { name: 'Split Selected' }).click();
  await expect(trackOf(page, 'Video 2').locator('[data-clip-id]')).toHaveCount(2);
  await expect(trackOf(page, 'Video 1').locator('[data-clip-id]')).toHaveCount(1);

  await trackOf(page, 'Audio 2').getByRole('button', { name: 'Mute Audio 2' }).click();
  expect((await planPaths(page, 20)).audible).toEqual(['/clips/one.wav']);
  await trackOf(page, 'Audio 2').getByRole('button', { name: 'Mute Audio 2' }).click();
  expect((await planPaths(page, 20)).audible).toEqual(['/clips/one.wav', '/clips/two.wav']);
});
