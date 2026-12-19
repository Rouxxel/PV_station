import { expect, test, type Page } from '@playwright/test';

type CodecHarness = typeof import('../../src/test/harness/codec.ts');

// page.evaluate callbacks run in the browser, so each one reads the module from
// window.__harness itself instead of calling a Node-side helper.
async function openHarness(page: Page): Promise<void> {
  await page.goto('/harness.html');
  await page.waitForFunction(() => window.__harness?.['codec'] !== undefined);
}

const ALPHAS = [0, 1, 2, 127, 128, 200, 254, 255] as const;

/** Straight RGBA8 fixture covering every alpha of interest with varied colours, odd width. */
function fixture(width: number, height: number): number[] {
  const pixels: number[] = [];
  for (let i = 0; i < width * height; i++) {
    const alpha = ALPHAS[i % ALPHAS.length] ?? 255;
    pixels.push((i * 37 + 11) % 256, (i * 91 + 200) % 256, (255 - i * 53) & 255, alpha);
  }
  // Extremes under partial alpha: colours a premultiplied store cannot keep.
  pixels.splice(4 * 1, 4, 255, 255, 255, 1);
  pixels.splice(4 * 2, 4, 3, 250, 128, 1);
  pixels.splice(4 * 3, 4, 254, 1, 77, 254);
  return pixels;
}

/** Indices of pixels whose bytes differ (one pass, asserted once). */
function differingPixels(expected: number[], actual: number[]): number[] {
  const bad: number[] = [];
  for (let i = 0; i < expected.length; i += 4) {
    for (let k = 0; k < 4; k++) {
      if (expected[i + k] !== actual[i + k]) {
        bad.push(i / 4);
        break;
      }
    }
  }
  return bad;
}

test.beforeEach(async ({ page }) => {
  await openHarness(page);
});

test('PNG encode then decode is lossless, including alpha 1 and 254', async ({ page }) => {
  const [width, height] = [37, 23];
  const pixels = fixture(width, height);
  const result = await page.evaluate(
    ([p, w, h]) => (window.__harness?.['codec'] as CodecHarness).pngRoundTrip(p, w, h),
    [pixels, width, height] as const,
  );
  expect([result.width, result.height]).toEqual([width, height]);
  expect(result.pixels.length).toBe(pixels.length);
  expect(differingPixels(pixels, result.pixels)).toEqual([]);
});

test('the browser canvas PNG encoder is not used because it loses partial-alpha colour', async ({
  page,
}) => {
  const [width, height] = [37, 23];
  const pixels = fixture(width, height);
  const result = await page.evaluate(
    ([p, w, h]) => (window.__harness?.['codec'] as CodecHarness).canvasPngRoundTrip(p, w, h),
    [pixels, width, height] as const,
  );
  expect(differingPixels(pixels, result.pixels).length).toBeGreaterThan(0);
});

test('JPEG encode then decode stays close, has no alpha and composites onto white', async ({
  page,
}) => {
  // Smooth opaque gradient left, a fully transparent band right (must decode as white).
  const [width, height] = [32, 16];
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= 24) pixels.push(10, 20, 30, 0);
      else pixels.push(40 + x * 4, 200 - y * 6, 120, 255);
    }
  }
  const result = await page.evaluate(
    ([p, w, h]) => (window.__harness?.['codec'] as CodecHarness).jpegRoundTrip(p, w, h, 0.95),
    [pixels, width, height] as const,
  );
  expect(result.header).toEqual([0xff, 0xd8, 0xff]);
  expect([result.width, result.height]).toEqual([width, height]);

  let worst = 0;
  let total = 0;
  let nonOpaque = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const transparent = pixels[i + 3] === 0;
    for (let k = 0; k < 3; k++) {
      const expected = transparent ? 255 : (pixels[i + k] ?? 0);
      const error = Math.abs(expected - (result.pixels[i + k] ?? 0));
      worst = Math.max(worst, error);
      total += error;
    }
    if (result.pixels[i + 3] !== 255) nonOpaque++;
  }
  expect(nonOpaque).toBe(0);
  // Lossy, chroma-subsampled: small on average, larger only where the hard edge rings.
  expect(total / ((pixels.length / 4) * 3)).toBeLessThanOrEqual(3);
  expect(worst).toBeLessThanOrEqual(32);
});

test('WebP files decode to their size', async ({ page }) => {
  const pixels = Array.from({ length: 9 * 5 }, () => [200, 100, 50, 255]).flat();
  const result = await page.evaluate(
    (p) => (window.__harness?.['codec'] as CodecHarness).webpDecode(p, 9, 5),
    pixels,
  );
  expect([result.width, result.height]).toEqual([9, 5]);
  expect(result.pixels.slice(0, 4).map((v, k) => Math.abs(v - (pixels[k] ?? 0)) <= 6)).toEqual([
    true,
    true,
    true,
    true,
  ]);
});

test('damaged, unsupported and oversized images reject with typed codes', async ({ page }) => {
  const codes = await page.evaluate(async () => {
    const codec = window.__harness?.['codec'] as CodecHarness;
    const valid = codec.encodedPng(
      Array.from({ length: 8 * 8 * 4 }, (_, i) => (i * 13) % 256),
      8,
      8,
    );
    const truncated = valid.slice(0, 40);
    // Overwrite the IDAT payload with garbage (keeps the header so the format is recognised).
    const garbled = valid.map((value, i) => (i > 41 && i < valid.length - 12 ? 0x5a : value));
    // IHDR claiming 20000 × 10 px.
    const huge = [...valid];
    huge.splice(16, 4, 0, 0, 0x4e, 0x20);
    const random = Array.from({ length: 64 }, (_, i) => (i * 97 + 5) % 256);
    return {
      truncated: await codec.decodeErrorCode(truncated, 'image/png'),
      garbled: await codec.decodeErrorCode(garbled, 'image/png'),
      randomAsPng: await codec.decodeErrorCode(random, 'image/png'),
      badJpeg: await codec.decodeErrorCode([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xd9]),
      unknown: await codec.decodeErrorCode(random),
      gif: await codec.decodeErrorCode(valid, 'image/gif'),
      huge: await codec.decodeErrorCode(huge, 'image/png'),
      valid: await codec.decodeErrorCode(valid, 'image/png'),
    };
  });
  expect(codes).toEqual({
    truncated: 'CORRUPT_IMAGE',
    garbled: 'CORRUPT_IMAGE',
    randomAsPng: 'CORRUPT_IMAGE',
    badJpeg: 'CORRUPT_IMAGE',
    unknown: 'UNSUPPORTED_FORMAT',
    gif: 'UNSUPPORTED_FORMAT',
    huge: 'TOO_LARGE',
    valid: 'resolved',
  });
});

test('PPI written into encoded PNG and JPEG files reads back and keeps them decodable', async ({
  page,
}) => {
  const results = await page.evaluate(async () => {
    const codec = window.__harness?.['codec'] as CodecHarness;
    return Promise.all([72, 96, 300].map((ppi) => codec.ppiOnEncodedFiles(ppi)));
  });
  expect(results).toEqual(
    [72, 96, 300].map((ppi) => ({ png: ppi, jpeg: ppi, pngPixelsKept: true, jpegWidth: 4 })),
  );
});

test('the native bridge falls back to a virtual file system in the browser', async ({ page }) => {
  const result = await page.evaluate(
    (bytes) => (window.__harness?.['codec'] as CodecHarness).nativeFallbackRoundTrip(bytes),
    [0, 1, 2, 253, 254, 255],
  );
  expect(result).toEqual({
    native: false,
    read: [0, 1, 2, 253, 254, 255],
    replaced: [7, 7],
    list: ['a.jpg', 'photo é.png'],
    missingRead: 'not-found',
    removedRead: 'not-found',
  });
});
