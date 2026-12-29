import { expect, test, type Page } from '@playwright/test';

type BrushHarness = typeof import('../../src/test/harness/brush.ts');
type StrokeCase = import('../../src/test/harness/brush.ts').StrokeCase;
type StrokePoint = import('../../src/core/brush/dabs.ts').StrokePoint;
type Dab = import('../../src/core/brush/dabs.ts').Dab;

const TOLERANCE = 2;

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['brush'] !== undefined);
}

async function strokeCase(page: Page, input: StrokeCase) {
  return page.evaluate(
    (args) => (window.__harness?.['brush'] as unknown as BrushHarness).strokeCase(args),
    input,
  );
}

/**
 * Indices (with both values) where GPU and CPU differ by more than the tolerance. With
 * `channels = 4`, colour is ignored where both alphas are 0 (it has no meaning there, and the
 * float readback keeps colour under an alpha that only rounds to 0).
 */
function mismatches(gpu: number[], cpu: number[], channels: 1 | 4 = 1): string[] {
  const bad: string[] = [];
  if (gpu.length !== cpu.length) return [`length ${gpu.length} vs ${cpu.length}`];
  for (let i = 0; i < gpu.length; i++) {
    const alpha = i - (i % channels) + 3;
    if (channels === 4 && i % 4 !== 3 && gpu[alpha] === 0 && cpu[alpha] === 0) continue;
    if (Math.abs((gpu[i] ?? 0) - (cpu[i] ?? 0)) > TOLERANCE) {
      bad.push(`${i}: gpu ${gpu[i]} cpu ${cpu[i]}`);
    }
  }
  return bad.slice(0, 20);
}

/** Deterministic LCG so fixtures are identical on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Straight RGBA8 background with varied colour and alpha (including 0 and 255). */
function rgbaBackground(width: number, height: number, seed: number): number[] {
  const next = random(seed);
  const pixels: number[] = [];
  const alphas = [0, 255, 40, 128, 200];
  for (let i = 0; i < width * height; i++) {
    const rgb = [next(), next(), next()].map((v) => Math.floor(v * 256));
    const alpha = alphas[Math.floor(next() * alphas.length)] ?? 255;
    // Colour under alpha 0 cannot survive the premultiplied GPU textures: keep it 0.
    pixels.push(...(alpha === 0 ? [0, 0, 0] : rgb), alpha);
  }
  return pixels;
}

function maskBackground(width: number, height: number, seed: number): number[] {
  const next = random(seed);
  return Array.from({ length: width * height }, () => Math.floor(next() * 256));
}

/** A wavy stroke across a 64x48 canvas, as 40 pointer events with varying pressure. */
function wave(): StrokePoint[] {
  return Array.from({ length: 40 }, (_, i) => ({
    x: 4.3 + i * 1.45,
    y: 24 + 13 * Math.sin(i / 5),
    pressure: 0.4 + 0.6 * Math.abs(Math.sin(i / 7)),
  }));
}

test.beforeEach(async ({ page }) => {
  await openHarness(page);
});

test('GPU dab coverage matches the CPU reference for hard and soft dabs', async ({ page }) => {
  const dabs: Dab[] = [
    { x: 16, y: 16, size: 20, flowAlpha: 1 },
    { x: 15.3, y: 16.7, size: 13.4, flowAlpha: 1 },
    { x: 16.5, y: 15.25, size: 5, flowAlpha: 1 },
    { x: 10.8, y: 20.1, size: 1, flowAlpha: 1 },
    { x: 16.1, y: 16.9, size: 28.6, flowAlpha: 1 },
  ];
  const failures: string[] = [];
  for (const hardness of [1, 0, 0.5]) {
    for (const dab of dabs) {
      const { gpu, cpu } = await page.evaluate(
        ([d, h]) =>
          (window.__harness?.['brush'] as unknown as BrushHarness).dabCoverageCase(d, h, 32, 32),
        [dab, hardness] as const,
      );
      const bad = mismatches(gpu, cpu);
      if (bad.length > 0) failures.push(`hardness ${hardness} ${JSON.stringify(dab)}: ${bad}`);
      // Sanity: the dab actually painted something.
      if (Math.max(...gpu) === 0) failures.push(`empty dab ${JSON.stringify(dab)}`);
    }
  }
  expect(failures).toEqual([]);
});

for (const mode of ['paint', 'erase'] as const) {
  test(`full ${mode} stroke on an rgba8 layer matches referenceStroke`, async ({ page }) => {
    const result = await strokeCase(page, {
      kind: 'rgba8',
      width: 64,
      height: 48,
      pixels: rgbaBackground(64, 48, mode === 'paint' ? 7 : 8),
      points: wave(),
      params: {
        mode,
        size: 11.5,
        hardness: 0.3,
        opacity: 0.8,
        flow: 0.35,
        color: [230, 40, 90],
        pressureSize: true,
        pressureOpacity: true,
      },
      batches: 5,
    });
    expect(result.floatMask).toBe(true);
    expect(result.dabCount).toBeGreaterThan(50);
    expect(result.dirtyRect).not.toBeNull();
    expect(mismatches(result.gpu, result.cpu, 4)).toEqual([]);
  });

  test(`full ${mode} stroke on an r8 mask matches referenceStroke`, async ({ page }) => {
    const result = await strokeCase(page, {
      kind: 'r8',
      width: 64,
      height: 48,
      pixels: maskBackground(64, 48, mode === 'paint' ? 9 : 10),
      points: wave(),
      params: { mode, size: 9, hardness: 0.8, opacity: 0.65, flow: 0.5, grey: 210 },
      batches: 3,
    });
    expect(result.dabCount).toBeGreaterThan(50);
    expect(mismatches(result.gpu, result.cpu)).toEqual([]);
  });
}

test('pixels outside the dirty rect are untouched and the rect bounds the stroke', async ({
  page,
}) => {
  const pixels = rgbaBackground(64, 48, 11).map((v, i) => (i % 4 === 3 ? 255 : v));
  const result = await strokeCase(page, {
    kind: 'rgba8',
    width: 64,
    height: 48,
    pixels,
    points: [
      { x: 20.5, y: 10, pressure: 1 },
      { x: 30, y: 20.5, pressure: 1 },
    ],
    params: { size: 6, color: [0, 0, 0] },
  });
  expect(result.dirtyRect).toEqual({ x: 17, y: 7, width: 16, height: 17 });
  const rect = result.dirtyRect ?? { x: 0, y: 0, width: 0, height: 0 };
  const changedOutside: number[] = [];
  for (let i = 0; i < 64 * 48; i++) {
    const x = i % 64;
    const y = Math.floor(i / 64);
    const inside =
      x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
    const same = [0, 1, 2, 3].every((k) => result.gpu[i * 4 + k] === pixels[i * 4 + k]);
    if (!inside && !same) changedOutside.push(i);
  }
  expect(changedOutside).toEqual([]);
});

test('opacity 0.5 caps many overlapping dabs at 0.5 coverage', async ({ page }) => {
  // 400 hard dabs at flow 1 circling inside a 12 px area of a transparent layer.
  const dabs: Dab[] = Array.from({ length: 400 }, (_, i) => ({
    x: 16 + 3 * Math.cos(i / 9),
    y: 16 + 3 * Math.sin(i / 11),
    size: 10,
    flowAlpha: 1,
  }));
  for (const kind of ['rgba8', 'r8'] as const) {
    const result = await strokeCase(page, {
      kind,
      width: 32,
      height: 32,
      pixels: new Array<number>(32 * 32 * (kind === 'r8' ? 1 : 4)).fill(0),
      points: [],
      dabs,
      params: { opacity: 0.5, flow: 1, hardness: 1, color: [255, 255, 255], grey: 255 },
      batches: 20,
    });
    const coverage = kind === 'r8' ? result.gpu : result.gpu.filter((_, i) => i % 4 === 3);
    // 0.5 x 255 = 127.5, so the 8-bit cap is 128.
    expect(Math.max(...coverage), kind).toBe(128);
    expect(mismatches(result.gpu, result.cpu, kind === 'r8' ? 1 : 4), kind).toEqual([]);
  }
});

for (const shape of ['round', 'soft-round', 'hard-round', 'square'] as const) {
  for (const kind of ['rgba8', 'r8'] as const) {
    test(`${shape} selection clip on an ${kind} target matches referenceStroke`, async ({
      page,
    }) => {
      const width = 64;
      const height = 48;
      // Left third unselected, middle third ramps 0..255, right third fully selected.
      const clip = Array.from({ length: width * height }, (_, i) => {
        const x = i % width;
        if (x < 21) return 0;
        if (x >= 43) return 255;
        return Math.round(((x - 21) / 21) * 255);
      });
      const pixels =
        kind === 'r8' ? maskBackground(width, height, 12) : rgbaBackground(width, height, 13);
      const result = await page.evaluate(
        (args) => {
          const harness = window.__harness?.['brush'] as unknown as BrushHarness;
          return harness.strokeCase({
            ...args.input,
            params: { ...args.input.params, clip: new Uint8Array(args.clip) },
          });
        },
        {
          clip,
          input: {
            kind,
            width,
            height,
            pixels,
            points: [
              { x: 2.35, y: 24.7, pressure: 1 },
              { x: 62.15, y: 23.3, pressure: 1 },
            ],
            params: {
              shape,
              size: 30,
              hardness: 0.6,
              opacity: 0.9,
              color: [20, 200, 90],
              grey: 230,
            },
            batches: 4,
          } satisfies StrokeCase,
        },
      );
      const channels = kind === 'r8' ? 1 : 4;
      expect(mismatches(result.gpu, result.cpu, channels)).toEqual([]);
      // Unselected pixels are bit-identical to the input; the selected part changed.
      const changedOutside: number[] = [];
      let changedInside = 0;
      for (let i = 0; i < width * height; i++) {
        const same = Array.from({ length: channels }, (_, k) => i * channels + k).every(
          (j) => result.gpu[j] === pixels[j],
        );
        if (clip[i] === 0 && !same) changedOutside.push(i);
        if (clip[i] === 255 && !same) changedInside++;
      }
      expect(changedOutside).toEqual([]);
      expect(changedInside).toBeGreaterThan(100);
    });
  }
}

test('the brush engine restores the GL state it touches', async ({ page }) => {
  const changed = await page.evaluate(() =>
    (window.__harness?.['brush'] as unknown as BrushHarness).stateIsolation(),
  );
  expect(changed).toEqual([]);
});
