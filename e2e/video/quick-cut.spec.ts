import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 } });

async function loadClip(page: Page, hasAudio: boolean) {
  await page.goto('/');
  await page.evaluate(async () => {
    const { newDocument, enableTimeline } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    newDocument({ name: 'Quick Cut', width: 1280, height: 720, background: 'transparent' });
    enableTimeline();
  });
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Video' })
    .click();
  await page.evaluate(async (hasAudio) => {
    const native = (await import(
      '/src/io/native.ts' as string
    )) as typeof import('../../src/io/native');
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const drawing = canvas.getContext('2d')!;
    const stream = canvas.captureStream(30);
    const context = hasAudio ? new AudioContext({ sampleRate: 48_000 }) : undefined;
    const oscillator = context?.createOscillator();
    if (context && oscillator) {
      await context.resume();
      const output = context.createMediaStreamDestination();
      oscillator.connect(output);
      oscillator.start();
      stream.addTrack(output.stream.getAudioTracks()[0]!);
    }

    // The browser bridge provides bytes and probe metadata. The actual media element decodes
    // moving images and optional source sound through its presentation clock.
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const finished = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
      recorder.onerror = reject;
    });
    recorder.start();
    let frame = 0;
    const timer = window.setInterval(() => {
      drawing.fillStyle = frame++ % 2 ? '#fff' : '#5270af';
      drawing.fillRect(0, 0, 64, 36);
    }, 16);
    await new Promise((resolve) => window.setTimeout(resolve, 2000));
    recorder.stop();
    window.clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop());
    await context?.close();
    const bytes = new Uint8Array(await (await finished).arrayBuffer());
    const path = '/local/Quick Cut.mp4';
    await native.writeFileAtomic(path, bytes);
    native.setDialogResponder(() => path);
    const timing = {
      first100ns: 0,
      last100ns: 19_666_667,
      end100ns: 20_000_000,
      count: 60,
      variableCadence: false,
    };
    native.setMediaProbeResponder(async () => ({
      video: {
        width: 64,
        height: 36,
        rotation: 0,
        frameRateNumerator: 30,
        frameRateDenominator: 1,
        timing,
      },
      audio: hasAudio ? { channels: 2, sampleRate: 48_000, timing } : null,
    }));
  }, hasAudio);
  await page.getByRole('button', { name: 'Import Media' }).click();
  await page.getByRole('button', { name: 'Preview Quick Cut.mp4' }).click();
  await page.getByRole('button', { name: 'Add to Timeline' }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled();
}

test('trims and splits the linked video, supports history, and plays its original audio', async ({
  page,
}) => {
  await loadClip(page, true);
  const timeline = page.getByRole('region', { name: 'Timeline', exact: true });
  const inFrame = timeline.getByRole('spinbutton', { name: 'In frame' });
  const outFrame = timeline.getByRole('spinbutton', { name: 'Out frame (exclusive)' });
  await inFrame.fill('4');
  await outFrame.fill('45');
  await timeline.getByRole('button', { name: 'Apply Trim' }).click();
  const playhead = page.getByRole('slider', { name: 'Timeline playhead' });
  await playhead.press('Home');
  await expect(
    page.getByRole('status').filter({ hasText: 'No clip at the playhead' }),
  ).toBeVisible();
  for (let frame = 0; frame < 8; frame++) await playhead.press('ArrowRight');
  await expect(playhead).toHaveValue('8');
  await timeline.getByRole('button', { name: 'Split at Playhead' }).click();
  const clips = timeline.getByRole('combobox', { name: 'Clip' });
  await expect(clips.locator('option')).toHaveCount(2);
  await expect(clips.locator('option').first()).toContainText('Frames 4–7');
  await expect(clips.locator('option').last()).toContainText('Frames 8–44');

  await page.keyboard.press('Control+z');
  await expect(clips.locator('option')).toHaveCount(1);
  await page.keyboard.press('Control+Shift+z');
  await expect(clips.locator('option')).toHaveCount(2);

  const video = page.locator('video[aria-label="Timeline preview"]');
  await video.evaluate((element: HTMLVideoElement) => {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    const gain = context.createGain();
    gain.gain.value = 0;
    context
      .createMediaElementSource(element)
      .connect(analyser)
      .connect(gain)
      .connect(context.destination);
    element.addEventListener(
      'play',
      () => {
        void context.resume();
      },
      { once: true },
    );
    const data = new Float32Array(analyser.fftSize);
    function sample() {
      analyser.getFloatTimeDomainData(data);
      const peak = data.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      if (peak > 0.02) element.dataset.decodedTone = 'true';
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(video).toHaveAttribute('data-decoded-tone', 'true');
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0.4);
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  expect(await video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeLessThan(
    1.6,
  );
});

test('plays a source with no audio and unloads when returning to Photo', async ({ page }) => {
  await loadClip(page, false);
  await page.getByRole('slider', { name: 'Timeline playhead' }).press('ArrowRight');
  await page.getByRole('button', { name: 'Split at Playhead' }).click();
  await expect(page.getByRole('combobox', { name: 'Clip' }).locator('option')).toHaveCount(2);
  const video = page.locator('video[aria-label="Timeline preview"]');
  await expect(video).toHaveJSProperty('muted', true);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0.15);
  const retained = await video.elementHandle();
  await page
    .getByRole('group', { name: 'Workspace' })
    .getByRole('button', { name: 'Photo' })
    .click();
  await expect(video).toHaveCount(0);
  expect(
    await retained!.evaluate((element: HTMLVideoElement) => ({
      paused: element.paused,
      hasSource: element.hasAttribute('src'),
    })),
  ).toEqual({ paused: true, hasSource: false });
});
