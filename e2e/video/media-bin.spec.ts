import { expect, test, type Page } from '@playwright/test';
import type { ClipId, TrackId } from '../../src/core/video/timeline';
import type { MediaProbeReport } from '../../src/io/native';

test.use({ viewport: { width: 1280, height: 800 } });

const media = (page: Page) => page.getByRole('region', { name: 'Media', exact: true });
const importButton = (page: Page) => media(page).getByRole('button', { name: 'Import Media' });
const longPath = 'C:\\媒体\\' + 'édition\\'.repeat(36) + '転送.mp4';
const timing = {
  count: 20,
  first100ns: -500_000,
  last100ns: 9_250_000,
  end100ns: 10_000_000,
  variableCadence: true,
};
const videoOnly: MediaProbeReport = {
  video: {
    width: 1920,
    height: 1080,
    rotation: 270,
    frameRateNumerator: 30_000,
    frameRateDenominator: 1001,
    timing,
  },
  audio: null,
};

async function selectPath(page: Page, path: string | null, report?: MediaProbeReport | string) {
  await page.evaluate(
    async ({ path, report }) => {
      const { setDialogResponder, setMediaProbeResponder, writeFileAtomic } = (await import(
        '/src/io/native.ts' as string
      )) as typeof import('../../src/io/native');
      setDialogResponder((dialog) => {
        if (dialog.kind !== 'open' || dialog.multiple || dialog.filters[0]?.name !== 'Media') {
          throw new Error('Expected the local media picker');
        }
        return path;
      });
      // Windows Media Foundation is exercised separately by the packaged Rust smoke.
      setMediaProbeResponder(async () => {
        if (typeof report === 'string') throw report;
        if (!path || !report) throw new Error('No AV probe result configured');
        await writeFileAtomic(path, new Uint8Array(0));
        return report;
      });
    },
    { path, report },
  );
}

async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const { documents, activeDocumentId, bufferStore } = getAppStore().getState();
    const { doc, history, dirty } = documents[activeDocumentId!]!;
    return {
      timeline: doc.timeline!,
      undoCount: history.undoCount,
      dirty,
      buffers: bufferStore.size,
    };
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const { newDocument, enableTimeline } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    newDocument({ name: 'Media project', width: 16, height: 16, background: 'white' });
    enableTimeline();
  });
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' })
    .click();
});

test('imports rotated VFR video-only metadata, detects a missing source, and relinks the same ID', async ({
  page,
}) => {
  const before = await snapshot(page);
  await selectPath(page, longPath, videoOnly);
  await importButton(page).click();
  await expect(media(page).getByText('Video only')).toBeVisible();
  const imported = await snapshot(page);
  const source = imported.timeline.sources[0]!;
  expect(source).toMatchObject({
    kind: 'video',
    path: longPath,
    video: {
      timeBase: { numerator: 1, denominator: 10_000_000 },
      extent: { startTick: -500_000, endTick: 10_000_000 },
      lastPresentationTick: 9_250_000,
      sampleCount: 20,
      rotation: 270,
      nominalFrameRate: { numerator: 30_000, denominator: 1001 },
      variableFrameRate: true,
    },
  });
  expect(source).not.toHaveProperty('audio');
  expect(imported.buffers).toBe(before.buffers);
  expect(imported.undoCount).toBe(before.undoCount + 1);

  await page.keyboard.press('Control+z');
  await expect(media(page).getByText('No media imported')).toBeVisible();
  expect(await snapshot(page)).toEqual(before);
  await page.keyboard.press('Control+Shift+z');
  await expect(media(page).getByText('Video only')).toBeVisible();
  expect(await snapshot(page)).toEqual(imported);

  await page.evaluate(
    async ({ path, sourceId }) => {
      const { getAppStore } = (await import(
        '/src/state/store.ts' as string
      )) as typeof import('../../src/state/store');
      const { removeFile } = (await import(
        '/src/io/native.ts' as string
      )) as typeof import('../../src/io/native');
      const store = getAppStore();
      const { activeDocumentId, documents } = store.getState();
      const entry = documents[activeDocumentId!]!;
      const timeline = entry.doc.timeline!;
      const tracks: typeof timeline.tracks = [
        {
          id: 'track' as TrackId,
          kind: 'video',
          clips: [
            {
              id: 'cut' as ClipId,
              sourceId,
              kind: 'video',
              frames: { startFrame: 4, endFrame: 21 },
              sourceStart: { numerator: -499_999, denominator: 2 },
            },
          ],
        },
      ];
      store.setState({
        documents: {
          ...documents,
          [entry.doc.id]: {
            ...entry,
            doc: { ...entry.doc, timeline: { ...timeline, tracks } },
          },
        },
      });
      await removeFile(path);
      window.dispatchEvent(new Event('focus'));
    },
    { path: longPath, sourceId: source.id },
  );

  await expect(media(page).getByText('Missing', { exact: true })).toBeVisible();
  const edited = await snapshot(page);
  const relink = media(page).getByRole('button', { name: 'Relink 転送.mp4' });
  const replacement = 'C:\\媒体\\replacement.mp4';
  await selectPath(page, replacement, {
    ...videoOnly,
    video: {
      ...videoOnly.video!,
      timing: { ...timing, last100ns: 1_000_000, end100ns: 2_000_000 },
    },
  });
  await relink.click();
  await expect(media(page).getByRole('alert')).toContainText('cover the existing edits');
  expect(await snapshot(page)).toEqual(edited);

  await selectPath(page, replacement, videoOnly);
  await relink.click();
  await expect(media(page).getByText('replacement.mp4')).toBeVisible();
  await expect(media(page).getByText('Missing', { exact: true })).toHaveCount(0);
  const relinked = await snapshot(page);
  expect(relinked.timeline.sources).toEqual([{ ...source, path: replacement }]);
  expect(relinked.timeline.tracks).toEqual(edited.timeline.tracks);
  await page.keyboard.press('Control+z');
  await expect(media(page).getByText('Missing', { exact: true })).toBeVisible();
  expect(await snapshot(page)).toEqual(edited);
  await page.keyboard.press('Control+Shift+z');
  await expect(media(page).getByText('replacement.mp4')).toBeVisible();
  expect(await snapshot(page)).toEqual(relinked);
});

test('imports separately linked PCM audio and decodes real PNG and JPEG stills', async ({
  page,
}) => {
  await selectPath(page, '/fixture/sound.wav', {
    video: null,
    audio: { channels: 2, sampleRate: 48_000, timing },
  });
  await importButton(page).click();
  await expect(media(page).getByText('Audio', { exact: true })).toBeVisible();

  for (const format of ['png', 'jpeg']) {
    const path = '/fixture/still.' + (format === 'jpeg' ? 'jpg' : format);
    await selectPath(page, path);
    await page.evaluate(
      async ({ path, format }) => {
        const { writeFileAtomic } = (await import(
          '/src/io/native.ts' as string
        )) as typeof import('../../src/io/native');
        const canvas = new OffscreenCanvas(5, 7);
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#406040';
        ctx.fillRect(0, 0, 5, 7);
        const image = await canvas.convertToBlob({ type: 'image/' + format });
        await writeFileAtomic(path, new Uint8Array(await image.arrayBuffer()));
      },
      { path, format },
    );
    await importButton(page).click();
    await expect(media(page).getByText(path.split('/').at(-1)!)).toBeVisible();
    expect((await snapshot(page)).timeline.sources.at(-1)).toMatchObject({
      kind: 'still',
      path,
      image: { width: 5, height: 7, mime: 'image/' + format },
    });
  }
  expect((await snapshot(page)).timeline.sources[0]).toMatchObject({
    kind: 'audio',
    audio: { channels: 2, sampleRate: 48_000 },
  });
});

test('keeps the timeline and history unchanged after cancellation and invalid inputs', async ({
  page,
}) => {
  const before = await snapshot(page);
  for (const [path, response, message] of [
    [null, undefined, null],
    ['/fixture/missing.png', undefined, 'missing'],
    ['/fixture/truncated.mp4', 'corrupt-media', 'corrupt or incomplete'],
    ['/fixture/unsupported.mov', undefined, 'unsupported'],
  ] as const) {
    await selectPath(page, path, response);
    await importButton(page).click();
    await expect(importButton(page)).toBeEnabled();
    if (message) await expect(media(page).getByRole('alert')).toContainText(message);
    else await expect(media(page).getByRole('alert')).toHaveCount(0);
    expect(await snapshot(page)).toEqual(before);
  }
});

test('drops a deferred picker result after changing the timeline', async ({ page }) => {
  await page.evaluate(async () => {
    const { setDialogResponder } = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    setDialogResponder(
      () =>
        new Promise((resolve) =>
          window.addEventListener('release-picker', () => resolve('/old/late.png'), { once: true }),
        ),
    );
  });
  await importButton(page).click();
  await expect(media(page).getByRole('status')).toHaveText('Checking media…');
  await page.keyboard.press('Control+z');
  await expect(importButton(page)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+z');
  const before = await snapshot(page);
  await page.evaluate(() => window.dispatchEvent(new Event('release-picker')));
  await expect(importButton(page)).toBeEnabled();
  await expect(media(page).getByRole('alert')).toHaveCount(0);
  expect(await snapshot(page)).toEqual(before);
});
