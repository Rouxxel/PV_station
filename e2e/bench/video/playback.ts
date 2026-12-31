import type { Page } from '@playwright/test';

export async function observePlayback(page: Page, expectedFrames: number) {
  const panel = page.getByRole('region', { name: 'Preview', exact: true });
  const play = panel.getByRole('button', { name: 'Play', exact: true });
  await play.waitFor();
  const video = panel.getByLabel('Timeline preview', { exact: true });
  const frameMs = 1000 / 30;
  const monitor = await video.evaluateHandle(
    (node, { frameMs, expectedFrames }) => {
      if (!(node instanceof HTMLVideoElement)) throw new Error('Timeline player is missing.');
      const element = node;
      const preview = element.closest('[data-panel="preview"]');
      const playhead = preview?.querySelector<HTMLInputElement>('[aria-label="Timeline playhead"]');
      const button = preview?.querySelector<HTMLButtonElement>('button');
      const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
      const baseline = element.getVideoPlaybackQuality();
      const longTaskMs: number[] = [];
      const focusPaintMs: number[] = [];
      const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
        ? new PerformanceObserver((list) => {
            longTaskMs.push(...list.getEntries().map(({ duration }) => duration));
          })
        : null;
      let focused = foreground();
      let first: VideoFrameCallbackMetadata | undefined;
      let last: VideoFrameCallbackMetadata | undefined;
      let callback = 0;
      let focusDeadline = 0;
      let focusInput = 0;
      let sampledControl: HTMLElement | undefined;
      let usePlayhead = true;
      let startedEpochMs = 0;

      const result = new Promise<{
        foreground: boolean;
        reason: string | null;
        expectedFrames: number;
        presentedFrames: number | null;
        reportedDroppedFrames: number;
        missedClockSlots: number;
        dropPercent: number | null;
        mediaSpanMs: number | null;
        displaySpanMs: number | null;
        focusPaintMs: number[];
        longTaskMs: number[];
        startedEpochMs: number;
        endedEpochMs: number;
      }>((resolve) => {
        const updateFocus = () => {
          focused &&= foreground();
        };
        const onFrame = (now: number, frame: VideoFrameCallbackMetadata) => {
          focused &&= foreground();
          if (!first) {
            first = frame;
            startedEpochMs = performance.timeOrigin + now;
            focusDeadline = now + 2_000;
          }
          last = frame;
          callback = element.requestVideoFrameCallback(onFrame);
        };
        let focusFrame = 0;
        const sampleFocus = (now: number) => {
          focusFrame = requestAnimationFrame(sampleFocus);
          if (!first || element.paused) return;
          if (sampledControl) {
            if (document.activeElement === sampledControl) focusPaintMs.push(now - focusInput);
            sampledControl = undefined;
          } else if (now >= focusDeadline) {
            sampledControl = (usePlayhead ? playhead : button) ?? undefined;
            usePlayhead = !usePlayhead;
            focusInput = now;
            focusDeadline = now + 2_000;
            sampledControl?.focus({ preventScroll: true });
          }
        };
        focusFrame = requestAnimationFrame(sampleFocus);
        const finish = (failure: string | null) => {
          clearTimeout(timeout);
          cancelAnimationFrame(focusFrame);
          element.cancelVideoFrameCallback(callback);
          observer?.takeRecords().forEach(({ duration }) => longTaskMs.push(duration));
          observer?.disconnect();
          window.removeEventListener('blur', updateFocus);
          document.removeEventListener('visibilitychange', updateFocus);
          element.removeEventListener('pause', paused);
          element.removeEventListener('ended', ended);
          element.removeEventListener('error', failed);
          const reportedDroppedFrames =
            element.getVideoPlaybackQuality().droppedVideoFrames - baseline.droppedVideoFrames;
          const mediaSpanMs = first && last ? (last.mediaTime - first.mediaTime) * 1_000 : null;
          const displaySpanMs =
            first && last ? last.expectedDisplayTime - first.expectedDisplayTime : null;
          const presentedFrames =
            first && last ? last.presentedFrames - first.presentedFrames + 1 : null;
          const lateClockSlots =
            displaySpanMs !== null && mediaSpanMs !== null
              ? Math.max(0, Math.floor((displaySpanMs - mediaSpanMs - frameMs) / frameMs))
              : 0;
          const reason =
            failure ??
            (!first || !last || first.mediaTime > frameMs / 1_000
              ? 'First presented frame was not observed'
              : element.currentTime * 1_000 < (expectedFrames - 2) * frameMs
                ? 'Playback stopped before the reference clip completed'
                : null);
          resolve({
            foreground: focused && foreground(),
            reason,
            expectedFrames,
            presentedFrames,
            reportedDroppedFrames,
            missedClockSlots: lateClockSlots,
            dropPercent:
              reason || presentedFrames === null
                ? null
                : (Math.max(
                    reportedDroppedFrames,
                    expectedFrames - presentedFrames,
                    lateClockSlots,
                    0,
                  ) /
                    expectedFrames) *
                  100,
            mediaSpanMs,
            displaySpanMs,
            focusPaintMs,
            longTaskMs,
            startedEpochMs,
            endedEpochMs: Date.now(),
          });
        };
        const paused = () => finish(null);
        const ended = () => finish(null);
        const failed = () => finish('Timeline media reported a playback error');
        const timeout = setTimeout(
          () => finish('Timeline playback did not finish within 85 seconds'),
          85_000,
        );
        window.addEventListener('blur', updateFocus);
        document.addEventListener('visibilitychange', updateFocus);
        element.addEventListener('pause', paused);
        element.addEventListener('ended', ended);
        element.addEventListener('error', failed);
        observer?.observe({ type: 'longtask' });
        callback = element.requestVideoFrameCallback(onFrame);
      });
      return { result };
    },
    { frameMs, expectedFrames },
  );
  try {
    await play.click({ timeout: 15_000 });
    return await monitor.evaluate(({ result }) => result);
  } finally {
    await monitor.dispose();
  }
}
