import type { Page } from '@playwright/test';
import { p95 } from './workloads';

export async function timingControl(page: Page, durationMs = 650) {
  const sample = await page.evaluate(async (durationMs) => {
    const start = performance.now();
    const intervals: number[] = [];
    const focused = () => document.visibilityState === 'visible' && document.hasFocus();
    let fore = focused();
    let previous: number | undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, durationMs + 850);
      const sampleFrame = (now: number) => {
        if (previous !== undefined) intervals.push(now - previous);
        previous = now;
        fore &&= focused();
        if (performance.now() - start < durationMs) requestAnimationFrame(sampleFrame);
        else {
          clearTimeout(timer);
          resolve();
        }
      };
      requestAnimationFrame(sampleFrame);
    });
    return { intervals, foreground: fore && focused() };
  }, durationMs);
  const intervalP95Ms = p95(sample.intervals);
  return {
    frames: sample.intervals.length,
    intervalP95Ms,
    foreground: sample.foreground,
    valid:
      sample.foreground &&
      sample.intervals.length >= 10 &&
      intervalP95Ms !== null &&
      intervalP95Ms < 25,
  };
}

export function longTaskControl(page: Page) {
  return page.evaluate(async () => {
    if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) return false;
    const durations: number[] = [];
    const observer = new PerformanceObserver((list) => {
      durations.push(...list.getEntries().map(({ duration }) => duration));
    });
    observer.observe({ type: 'longtask' });
    try {
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          const end = performance.now() + 70;
          while (performance.now() < end) {
            // Deliberate positive control outside all measurement windows.
          }
          resolve();
        }, 0);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      durations.push(...observer.takeRecords().map(({ duration }) => duration));
      return durations.some((duration) => duration > 50);
    } finally {
      observer.disconnect();
    }
  });
}

interface Workload {
  frames: number[];
  paceMs: number | null;
}

export function observePreview(page: Page, workload: Workload) {
  return page.evaluate(async ({ frames, paceMs }) => {
    const range = document.querySelector<HTMLInputElement>('input[aria-label="Source frame"]');
    const panel = range?.closest('[data-panel="preview"]');
    const canvas = panel?.querySelector('canvas');
    const position = panel?.querySelector('.video-preview__position');
    const rangeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!range || !canvas || !position || !rangeSetter) throw new Error('Preview controls missing');

    const sample = (frame: number) => ({
      frame,
      issuedAt: null as number | null,
      uiMs: null as number | null,
      seekMs: null as number | null,
    });
    const samples = frames.map(sample);
    const longTaskMs: number[] = [];
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
    let focused = foreground();
    const loseFocus = () => {
      focused = false;
    };
    const visibilityChanged = () => {
      focused &&= foreground();
    };
    window.addEventListener('blur', loseFocus);
    document.addEventListener('visibilitychange', visibilityChanged);
    const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
      ? new PerformanceObserver((list) =>
          longTaskMs.push(...list.getEntries().map((e) => e.duration)),
        )
      : null;

    let active: (typeof samples)[number] | undefined;
    let lastUi = false;
    let lastFrame = false;
    let id: number;
    const onFrame = (now: number) => {
      focused &&= foreground();
      if (active?.issuedAt !== null && active?.issuedAt !== undefined && now >= active.issuedAt) {
        const { frame, issuedAt } = active;
        const ui = position.textContent?.startsWith('Frame ' + (frame + 1) + ' of ') ?? false;
        const tick = canvas.dataset.presentationTick;
        const correct =
          !canvas.hidden &&
          tick !== undefined &&
          Math.abs(Number(tick) - (frame * 10_000_000) / 30) <= 1;
        // Require a rendering opportunity after the matching UI or canvas update.
        if (lastUi && ui) active.uiMs ??= now - issuedAt;
        if (lastFrame && correct) active.seekMs ??= now - issuedAt;
        lastUi = ui;
        lastFrame = correct;
      }
      id = requestAnimationFrame(onFrame);
    };
    const issue = (next: (typeof samples)[number]) => {
      active = next;
      lastUi = false;
      lastFrame = false;
      next.issuedAt = performance.now();
      // Use the range input's native setter so React receives the value change.
      rangeSetter.call(range, String(next.frame));
      range.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await pause(0);
    const start = performance.now();
    observer?.observe({ type: 'longtask' });
    id = requestAnimationFrame(onFrame);
    try {
      for (const [index, next] of samples.entries()) {
        if (!focused) break;
        if (paceMs !== null) {
          const scheduled = start + index * paceMs;
          // Keep the original schedule. A blocked timer does not turn several slots into a burst.
          while (performance.now() < scheduled) await pause(scheduled - performance.now());
          if (performance.now() >= scheduled + paceMs) continue;
          issue(next);
        } else {
          issue(next);
          while (focused && next.seekMs === null && performance.now() - next.issuedAt! < 2_000)
            await pause(8);
        }
      }
      if (paceMs !== null && focused) {
        const remaining = start + frames.length * paceMs - performance.now();
        if (remaining > 0) await pause(remaining);
      }
      const end = performance.now();
      await pause(0);
      await pause(0);
      if (observer) longTaskMs.push(...observer.takeRecords().map((e) => e.duration));
      return {
        samples,
        longTaskMs,
        foreground: focused && foreground(),
        startedPageMs: start,
        startedEpochMs: performance.timeOrigin + start,
        endedEpochMs: performance.timeOrigin + end,
      };
    } finally {
      cancelAnimationFrame(id);
      observer?.disconnect();
      window.removeEventListener('blur', loseFocus);
      document.removeEventListener('visibilitychange', visibilityChanged);
    }
  }, workload);
}
