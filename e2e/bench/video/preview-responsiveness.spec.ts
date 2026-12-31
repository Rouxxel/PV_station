import { chromium, expect, test } from '@playwright/test';
import { memoryBudget } from './memory';
import { longTaskControl, observePreview, timingControl } from './observe';
import { observePlayback } from './playback';
import { createProject, importBrowserDouble, openSource, preview } from './setup';
import { budgets, compare, fixtures, p95, seekOrder, sourceFrames } from './workloads';

declare const process: { env: Record<string, string | undefined> };

const fixtureName = process.env['PV_VIDEO_FIXTURE'];
const cdpPort = process.env['PV_VIDEO_CDP_PORT'];
if (
  cdpPort !== undefined &&
  (!/^\d{4,5}$/.test(cdpPort) || Number(cdpPort) > 65535 || !fixtureName)
) {
  throw new Error('Set a local PV_VIDEO_CDP_PORT and PV_VIDEO_FIXTURE for packaged measurements.');
}
const selected = fixtures.filter(({ name }) => !fixtureName || name === fixtureName);
if (selected.length === 0) throw new Error('Unknown PV_VIDEO_FIXTURE: ' + fixtureName);

for (const fixture of selected) {
  test(fixture.name + ' source preview responsiveness', async ({ baseURL }, info) => {
    const connection = cdpPort
      ? await chromium.connectOverCDP('http://127.0.0.1:' + cdpPort)
      : await chromium.launch({ headless: false });
    const packaged = cdpPort !== undefined;
    const reports = [];
    try {
      const page = packaged
        ? connection.contexts()[0]?.pages()[0]
        : await connection.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
      if (!page) throw new Error('The packaged WebView2 window is missing');
      if (!packaged) await page.goto('/');
      else if (
        !(await page.evaluate(() =>
          Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__),
        ))
      )
        throw new Error('The endpoint is not the packaged Tauri application.');

      const targets = budgets(fixture);
      await createProject(page, fixture);
      if (!packaged) await importBrowserDouble(page, fixture);
      await page.bringToFront();
      const longTaskVerified = await longTaskControl(page);
      const idleStart = Date.now();
      const idle = await timingControl(page, 2_000);
      const idleEnd = Date.now();
      const firstSource = await openSource(page, fixture, packaged);
      if (!packaged) {
        await preview(page).getByRole('slider').press('ArrowRight');
        await expect(preview(page).getByRole('img')).toHaveAttribute(
          'data-presentation-tick',
          '333333',
        );
      }
      // Warm the app and file cache. The native preview starts a fresh helper for every request.
      if (!firstSource.error && idle.valid)
        await observePreview(page, { frames: [15, 300, 600], paceMs: null });
      for (const repeat of firstSource.error ? [] : [0, 1]) {
        const order = seekOrder(fixture, repeat);
        const slotCount = packaged ? (fixture.gop === 240 ? 300 : sourceFrames) : 60;
        const paced = Array.from({ length: slotCount }, (_, slot) =>
          fixture.gop === 240 ? order[slot % order.length]! : slot,
        );
        for (const [name, frames, paceMs] of [
          ['warm random seek', order, null],
          [
            fixture.gop === 240 ? 'long-GOP scrub burst' : 'paced source requests',
            paced,
            1000 / 30,
          ],
        ] as const) {
          const before = await timingControl(page);
          const result = await observePreview(page, { frames: before.valid ? frames : [], paceMs });
          const after = await timingControl(page);
          const valid = before.valid && after.valid && result.foreground;
          const reason = !valid
            ? 'Invalid timing control or lost WebView focus'
            : !packaged
              ? 'Browser decoder double'
              : undefined;
          const missedPacedSlots =
            paceMs === null || !valid
              ? null
              : result.samples.filter((sample, index) => {
                  const deadline = result.startedPageMs + (index + 1) * paceMs;
                  return (
                    sample.issuedAt === null ||
                    sample.seekMs === null ||
                    sample.issuedAt + sample.seekMs > deadline
                  );
                }).length;
          const seekTimeouts = result.samples.filter(({ seekMs }) => seekMs === null).length;
          const uiUnobserved = result.samples.filter(({ uiMs }) => uiMs === null).length;
          // In a sequential seek a timeout is a measured lower bound. Paced requests can be superseded.
          const seekP95 =
            paceMs === null ? p95(result.samples.map(({ seekMs }) => seekMs ?? 2_000)) : null;
          const uiP95 = p95(
            paceMs === null
              ? result.samples.map(({ uiMs }) => uiMs ?? 2_000)
              : result.samples.flatMap(({ uiMs }) => (uiMs === null ? [] : [uiMs])),
          );
          reports.push({
            repeat: repeat + 1,
            name,
            before,
            after,
            valid,
            seek: compare(
              seekP95,
              targets.seek,
              reason ?? (paceMs !== null ? 'Paced workload. See warm random seek.' : undefined),
            ),
            ui: compare(
              uiP95,
              targets.ui,
              reason ??
                (paceMs !== null
                  ? 'Observed input paints only. Some requests may have been superseded.'
                  : undefined),
            ),
            longTasks: compare(
              result.longTaskMs.filter((ms) => ms > 50).length,
              targets.longTasks,
              reason ?? (!longTaskVerified ? 'Long Task positive control failed' : undefined),
            ),
            seekTimeouts: paceMs === null && valid ? seekTimeouts : null,
            uiUnobserved,
            missedPacedSlots,
            pacedSlots: paceMs === null ? null : frames.length,
            ...result,
          });
        }
      }
      const playback = [];
      const playbackWindows: { startedEpochMs: number; endedEpochMs: number }[] = [];
      if (packaged && fixture.gop !== 240) {
        await page.getByRole('button', { name: 'Add to Timeline', exact: true }).click();
        await expect(preview(page).getByRole('button', { name: 'Play', exact: true })).toBeEnabled({
          timeout: 15_000,
        });
        for (const repeat of [1, 2]) {
          const before = await timingControl(page);
          const result = before.valid ? await observePlayback(page, sourceFrames) : null;
          const after = await timingControl(page);
          const reason =
            !before.valid || !after.valid || !result?.foreground
              ? 'Invalid timing control or lost WebView focus'
              : (result.reason ?? undefined);
          if (result && !reason) playbackWindows.push(result);
          playback.push({
            repeat,
            before,
            after,
            result,
            drops: compare(result?.dropPercent ?? null, targets.drops, reason),
            ui: compare(
              p95(result?.focusPaintMs ?? []),
              targets.ui,
              reason ??
                ((result?.focusPaintMs.length ?? 0) < 10
                  ? 'Insufficient focus samples'
                  : undefined),
            ),
            longTasks: compare(
              result?.longTaskMs.filter((ms) => ms > 50).length ?? null,
              targets.longTasks,
              reason ?? (!longTaskVerified ? 'Long Task positive control failed' : undefined),
            ),
          });
        }
      }
      const validDrops = playback.filter((row) => row.drops.status !== 'UNVERIFIED');
      const missingPlayback =
        fixture.gop === 240
          ? 'Long-GOP is a separate scrub stress case'
          : !packaged
            ? 'Browser decoder double'
            : validDrops.length < 2
              ? 'Two valid continuous playback runs are required'
              : undefined;
      const drops = compare(
        validDrops.length ? Math.max(...validDrops.map(({ drops }) => drops.measured!)) : null,
        targets.drops,
        missingPlayback,
      );
      const memory = await memoryBudget(
        packaged ? process.env['PV_VIDEO_MEMORY_LOG'] : undefined,
        targets.memory,
        { start: idleStart, end: idleEnd },
        [...reports, ...playbackWindows],
      );
      const sourceMiss = reports.some(
        ({ seek, ui, longTasks }) =>
          seek.status === 'MISS' || ui.status === 'MISS' || longTasks.status === 'MISS',
      );
      const report = {
        fixture,
        mode: packaged ? 'packaged WebView2' : 'browser decoder double',
        longTaskVerified,
        idle,
        firstSource,
        reports,
        playback,
        drops,
        memory,
        playbackAcceptance:
          !firstSource.error &&
          drops.status === 'PASS' &&
          memory.status === 'PASS' &&
          reports
            .filter(({ name }) => name === 'warm random seek')
            .every(({ seek, ui, longTasks }) =>
              [seek, ui, longTasks].every(({ status }) => status === 'PASS'),
            ) &&
          playback.every(({ drops, ui, longTasks }) =>
            [drops, ui, longTasks].every(({ status }) => status === 'PASS'),
          )
            ? 'PASS'
            : 'BLOCKED',
        proxies:
          sourceMiss || memory.status === 'MISS'
            ? 'A source diagnostic exceeded its budget. Evaluate proxies later if profiling attributes the miss to decode/preroll or decoded-frame memory.'
            : 'Defer the proxy decision until a reference run establishes a decode or decoded-frame memory bottleneck.',
      };
      await info.attach(fixture.name + '.json', {
        body: JSON.stringify(report, null, 2),
        contentType: 'application/json',
      });
      console.log(fixture.name, report.mode, 'playback acceptance', report.playbackAcceptance);
      console.table(
        reports.map(
          ({ name, repeat, valid, seek, ui, longTasks, missedPacedSlots, pacedSlots }) => ({
            workload: name,
            repeat,
            valid,
            seek: seek.status,
            seekMs: seek.measured,
            ui: ui.status,
            uiMs: ui.measured,
            longTasks: longTasks.status,
            missedPacedSlots,
            pacedSlots,
          }),
        ),
      );
      if (playback.length) {
        console.table(
          playback.map(({ repeat, drops, ui, longTasks }) => ({
            repeat,
            drops: drops.status,
            dropPercent: drops.measured,
            ui: ui.status,
            uiMs: ui.measured,
            longTasks: longTasks.status,
          })),
        );
      }
      console.log({ firstSource, drops, memory, proxies: report.proxies });
    } finally {
      await connection.close();
    }
  });
}
