import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TextLayerData } from '../core/document/types';
import { rasterizeText, TEXT_FALLBACK_FAMILY } from './textRasterizer';

const source: TextLayerData = {
  text: '\u00c9t\u00e9\r\n\u0141\u00f3d\u017a\n\u00e9',
  fontFamily: 'Unavailable Test Font',
  fontSize: 10,
  color: [64, 128, 192, 255],
  alignment: 'left',
};

function mockCanvas() {
  const canvas = { width: 300, height: 150, getContext: () => context };
  const context = {
    font: '',
    fillStyle: '',
    measureText: vi.fn((text: string) => ({
      width: [...text].length * (context.font.includes('Local Font') ? 7 : 5),
      actualBoundingBoxAscent: 7,
      actualBoundingBoxDescent: 2,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: [...text].length * 5,
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    })),
    fillText: vi.fn(),
    fillRect: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (const [, textX, baseline] of context.fillText.mock.calls) {
        const index = (Math.floor(baseline) * width + Math.floor(textX)) * 4;
        data[index + 3] = 255;
      }
      return { data };
    }),
  };
  const load = vi.fn(async (font: string) =>
    font.includes(TEXT_FALLBACK_FAMILY) || font.includes('Web Font') ? [{}] : [],
  );
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('document', { fonts: { load }, createElement: () => canvas });
  return { context, load };
}

afterEach(() => vi.unstubAllGlobals());

describe('rasterizeText', () => {
  it('passes Unicode text unchanged to Canvas and lays out explicit line breaks', async () => {
    const { context } = mockCanvas();
    const raster = await rasterizeText(source);
    expect(raster.layout.lines.map(({ text, baseline }) => [text, baseline])).toEqual([
      ['\u00c9t\u00e9', 8],
      ['\u0141\u00f3d\u017a', 20],
      ['\u00e9', 32],
    ]);
    expect(context.fillText.mock.calls).toEqual([
      ['\u00c9t\u00e9', 0, 8],
      ['\u0141\u00f3d\u017a', 0, 20],
      ['\u00e9', 0, 32],
    ]);
    expect([raster.width, raster.height]).toEqual([20, 36]);
    expect(raster.pixels).toHaveLength(20 * 36 * 4);
    expect(raster.pixels[32 * 20 * 4 + 3]).toBe(255);
  });

  it.each([
    ['left', 2],
    ['center', 9.5],
    ['right', 17],
  ] as const)('places a %s-aligned line inside the padded background box', async (alignment, x) => {
    const { context } = mockCanvas();
    const raster = await rasterizeText({
      ...source,
      alignment,
      background: { color: [16, 32, 48, 128], padding: 2 },
    });
    expect(raster.layout.lines[2]?.x).toBe(x);
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 24, 40);
    expect(context.fillRect.mock.invocationCallOrder[0]).toBeLessThan(
      context.fillText.mock.invocationCallOrder[0]!,
    );
    expect(context.fillStyle).toBe('rgba(64, 128, 192, 1)');
  });

  it('uses the same packaged face and result for missing families', async () => {
    const { load } = mockCanvas();
    const missing = await rasterizeText(source);
    mockCanvas();
    const otherMissing = await rasterizeText({ ...source, fontFamily: 'Another Missing Font' });
    expect(missing.layout.fontFamily).toBe(TEXT_FALLBACK_FAMILY);
    expect(missing).toEqual(otherMissing);
    expect(source.fontFamily).toBe('Unavailable Test Font');
    expect(load.mock.calls.map(([font]) => font)).toEqual([
      '10px "Unavailable Test Font"',
      '10px "Space Grotesk Variable"',
    ]);
  });

  it.each(['Local Font', 'Web Font'])(
    'uses an available requested family (%s)',
    async (fontFamily) => {
      const { context, load } = mockCanvas();
      const raster = await rasterizeText({ ...source, fontFamily });
      expect(raster.layout.fontFamily).toBe(fontFamily);
      expect(context.font).toContain('"' + fontFamily + '"');
      expect(load).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects invalid styles and honors cancellation during font loading', async () => {
    const { load } = mockCanvas();
    await expect(rasterizeText({ ...source, fontSize: NaN })).rejects.toThrow(RangeError);
    const job = new AbortController();
    load.mockImplementationOnce(async () => {
      job.abort();
      return [];
    });
    await expect(rasterizeText(source, job.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
