import { expect, test, type Page } from '@playwright/test';

type ResampleHarness = typeof import('../../src/test/harness/resample.ts');
type ResampleCase = import('../../src/test/harness/resample.ts').ResampleCase;
type ResampleMethod = import('../../src/core/geometry/resample.ts').ResampleMethod;

const TOLERANCE = 2;
const METHODS: ResampleMethod[] = ['nearest', 'bilinear', 'bicubic'];
const GEOMETRIES: { label: string; scale?: number; rotate?: number }[] = [
  { label: 'scale 0.37x', scale: 0.37 },
  { label: 'scale 2.5x', scale: 2.5 },
  { label: 'rotate 17deg', rotate: 17 },
];

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['resample'] !== undefined);
}

async function compareCase(page: Page, input: ResampleCase) {
  return page.evaluate(
    (args) => (window.__harness?.['resample'] as unknown as ResampleHarness).compareCase(args),
    input,
  );
}

/** Indices where GPU and CPU differ by more than the tolerance; colour under alpha 0 is ignored. */
function mismatches(gpu: number[], cpu: number[], channels: 1 | 4): string[] {
  if (gpu.length !== cpu.length) return [`length ${gpu.length} vs ${cpu.length}`];
  const bad: string[] = [];
  for (let i = 0; i < gpu.length; i++) {
    const alpha = i - (i % channels) + 3;
    if (channels === 4 && i % 4 !== 3 && (gpu[alpha] === 0 || cpu[alpha] === 0)) continue;
    if (Math.abs((gpu[i] ?? 0) - (cpu[i] ?? 0)) > TOLERANCE) {
      bad.push(`${i}: gpu ${gpu[i]} cpu ${cpu[i]}`);
    }
  }
  return bad.slice(0, 20);
}

test.describe('GPU resampling matches the CPU reference', () => {
  test.beforeEach(async ({ page }) => {
    await openHarness(page);
  });

  for (const geometry of GEOMETRIES) {
    for (const method of METHODS) {
      test(`${method} ${geometry.label} (rgba)`, async ({ page }) => {
        const outcome = await compareCase(page, {
          kind: 'rgba8',
          width: 37,
          height: 29,
          seed: 17,
          method,
          ...(geometry.scale !== undefined ? { scale: geometry.scale } : {}),
          ...(geometry.rotate !== undefined ? { rotate: geometry.rotate } : {}),
        });
        expect(outcome.gpu.length).toBe(outcome.dstW * outcome.dstH * 4);
        expect(mismatches(outcome.gpu, outcome.cpu, 4)).toEqual([]);
      });
    }
  }

  for (const method of METHODS) {
    test(`${method} masks (r8) for every geometry`, async ({ page }) => {
      const bad: Record<string, string[]> = {};
      for (const geometry of GEOMETRIES) {
        const outcome = await compareCase(page, {
          kind: 'r8',
          width: 37,
          height: 29,
          seed: 5,
          method,
          ...(geometry.scale !== undefined ? { scale: geometry.scale } : {}),
          ...(geometry.rotate !== undefined ? { rotate: geometry.rotate } : {}),
        });
        const found = mismatches(outcome.gpu, outcome.cpu, 1);
        if (found.length > 0) bad[geometry.label] = found;
      }
      expect(bad).toEqual({});
    });
  }

  test('restores the GL state it touches', async ({ page }) => {
    const changed = await page.evaluate(() =>
      (window.__harness?.['resample'] as unknown as ResampleHarness).stateIsolation(),
    );
    expect(changed).toEqual([]);
  });
});
