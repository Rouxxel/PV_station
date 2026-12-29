import { describe, expect, it } from 'vitest';
import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../adjustments/types';
import type { AdjustmentLayer, AdjustmentParams, BlendMode, Layer } from '../document/types';
import {
  BACKDROP_RGB8,
  EXPECTED_BLEND,
  SEMI_BACKDROP_ALPHA8,
  SEMI_SOURCE_ALPHA8,
  SOURCE_RGB8,
  expectedSemi,
  rgba8,
} from '../../test/fixtures/compositing/blendCases';
import {
  clippedAdjustmentFixture,
  clippedAlphaFixture,
  clippedStackAdjustmentFixture,
  clippingBaseOpacityFixture,
  groupClippingBaseFixture,
  hiddenClippingBaseFixture,
  isolatedAdjustmentFixture,
  maskedIsolatedGroupFixture,
  maskedPassThroughGroupFixture,
  nestedGroupsFixture,
  passThroughAdjustmentFixture,
  passThroughGroupedFixture,
  passThroughGroupClippingBaseFixture,
  passThroughUngroupedFixture,
  translucentPassThroughFixture,
} from '../../test/fixtures/compositing/groups/cases';
import {
  adjustmentLayer,
  buffersOf,
  documentOf,
  groupLayer,
  maskValues,
  pixelLayer,
  rgbaPixels,
  solidRgba,
  type Rgba8,
} from '../../test/fixtures/compositing/builders';
import { compositeDocument, compositeLayers, type CompositeResult } from './reference';

const ALL_MODES = Object.keys(EXPECTED_BLEND) as BlendMode[];

const RED: Rgba8 = [255, 0, 0, 255];
const GREEN: Rgba8 = [0, 255, 0, 255];
const BLUE: Rgba8 = [0, 0, 255, 255];
const BLACK: Rgba8 = [0, 0, 0, 255];
const WHITE: Rgba8 = [255, 255, 255, 255];
const CLEAR: Rgba8 = [0, 0, 0, 0];
const GREY: Rgba8 = [64, 32, 16, 255];

function premultipliedAt(result: CompositeResult, x: number, y: number): number[] {
  const i = (y * result.width + x) * 4;
  return Array.from(result.premultiplied.subarray(i, i + 4));
}

function expectPremultiplied(actual: number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(4);
  expected.forEach((value, channel) => expect(actual[channel]).toBeCloseTo(value, 12));
}

function straight(result: CompositeResult): number[] {
  return Array.from(result.toStraightRgba8());
}

/** One-pixel document: a backdrop layer `bottom` and a source layer `top`. */
function twoPixelStack(bottom: Rgba8, top: Rgba8, topOverrides: Partial<Layer> = {}) {
  const doc = documentOf(1, 1, [
    pixelLayer('bottom'),
    { ...pixelLayer('top'), ...topOverrides } as Layer,
  ]);
  const buffers = buffersOf({
    'bottom-pixels': rgbaPixels([bottom]),
    'top-pixels': rgbaPixels([top]),
  });
  return compositeDocument(doc, buffers);
}

describe('compositeDocument: blend modes', () => {
  describe.each(ALL_MODES)('%s', (mode) => {
    it('opaque over opaque gives B(cb, cs)', () => {
      const result = twoPixelStack(rgba8(BACKDROP_RGB8, 255), rgba8(SOURCE_RGB8, 255), {
        blendMode: mode,
      });
      expectPremultiplied(premultipliedAt(result, 0, 0), [...EXPECTED_BLEND[mode], 1]);
      const expected8 = EXPECTED_BLEND[mode].map((c) => Math.round(c * 255));
      expect(straight(result)).toEqual([...expected8, 255]);
    });

    it('semi-transparent over semi-transparent follows the full formula', () => {
      const result = twoPixelStack(
        rgba8(BACKDROP_RGB8, SEMI_BACKDROP_ALPHA8),
        rgba8(SOURCE_RGB8, SEMI_SOURCE_ALPHA8),
        { blendMode: mode },
      );
      const expected = expectedSemi(mode);
      expectPremultiplied(premultipliedAt(result, 0, 0), expected);
      const [r, g, b, a] = expected;
      expect(straight(result)).toEqual([
        Math.round((r / a) * 255),
        Math.round((g / a) * 255),
        Math.round((b / a) * 255),
        Math.round(a * 255),
      ]);
    });
  });

  it('semi-transparent normal over semi-transparent matches literal values', () => {
    // as = ab = 0.5 via opacity: red over blue.
    const doc = documentOf(1, 1, [
      pixelLayer('bottom', { opacity: 0.5 }),
      pixelLayer('top', { opacity: 0.5 }),
    ]);
    const buffers = buffersOf({
      'bottom-pixels': rgbaPixels([BLUE]),
      'top-pixels': rgbaPixels([RED]),
    });
    const result = compositeDocument(doc, buffers);
    // r = 1·0.5·0.5 + 0.25·1 = 0.5, b = 1·0.5·0.5 = 0.25, a = 0.75
    expectPremultiplied(premultipliedAt(result, 0, 0), [0.5, 0, 0.25, 0.75]);
    expect(straight(result)).toEqual([170, 0, 85, 191]);
  });

  it('a blend mode over a transparent backdrop shows the plain source', () => {
    const doc = documentOf(1, 1, [pixelLayer('top', { blendMode: 'multiply' })]);
    const result = compositeDocument(
      doc,
      buffersOf({ 'top-pixels': rgbaPixels([[153, 255, 0, 153]]) }),
    );
    expect(straight(result)).toEqual([153, 255, 0, 153]);
  });
});

describe('compositeDocument: edge fixtures', () => {
  it('fully transparent pixels leave the backdrop unchanged and stay transparent', () => {
    const doc = documentOf(2, 1, [
      pixelLayer('bottom', { width: 2 }),
      pixelLayer('top', { width: 2 }),
    ]);
    const buffers = buffersOf({
      'bottom-pixels': rgbaPixels([BLUE, CLEAR]),
      'top-pixels': rgbaPixels([
        [255, 0, 0, 0],
        [255, 255, 255, 0],
      ]),
    });
    const result = compositeDocument(doc, buffers);
    expect(Array.from(result.premultiplied)).toEqual([0, 0, 1, 1, 0, 0, 0, 0]);
    expect(straight(result)).toEqual([0, 0, 255, 255, 0, 0, 0, 0]);
  });

  it('handles alpha 1/255 and 254/255 over an opaque backdrop', () => {
    const low = twoPixelStack(BLUE, [255, 0, 0, 1]);
    expectPremultiplied(premultipliedAt(low, 0, 0), [1 / 255, 0, 254 / 255, 1]);
    expect(straight(low)).toEqual([1, 0, 254, 255]);

    const high = twoPixelStack(BLUE, [255, 0, 0, 254]);
    expectPremultiplied(premultipliedAt(high, 0, 0), [254 / 255, 0, 1 / 255, 1]);
    expect(straight(high)).toEqual([254, 0, 1, 255]);
  });

  it('round-trips every alpha 1..255 over a transparent backdrop exactly', () => {
    const pixels: Rgba8[] = [];
    for (let alpha = 1; alpha <= 255; alpha++)
      pixels.push([255, 128, 1, alpha], [7, 200, 33, alpha]);
    const doc = documentOf(pixels.length, 1, [pixelLayer('layer', { width: pixels.length })]);
    const input = rgbaPixels(pixels);
    const result = compositeDocument(doc, buffersOf({ 'layer-pixels': input }));
    expect(straight(result)).toEqual(Array.from(input));
  });

  it('treats pixels outside a layer as transparent for that layer', () => {
    const doc = documentOf(4, 1, [
      pixelLayer('bottom', { width: 4 }),
      pixelLayer('top', { width: 2, offsetX: 1 }),
    ]);
    const buffers = buffersOf({
      'bottom-pixels': solidRgba(4, 1, BLUE),
      'top-pixels': solidRgba(2, 1, RED),
    });
    expect(straight(compositeDocument(doc, buffers))).toEqual([...BLUE, ...RED, ...RED, ...BLUE]);
  });

  it('clips layers that lie partially or fully outside the canvas', () => {
    const corner = rgbaPixels([RED, GREEN, BLUE, WHITE]); // 2×2: RED GREEN / BLUE WHITE
    const doc = documentOf(3, 3, [
      pixelLayer('topLeft', { buffer: 'corner', width: 2, height: 2, offsetX: -1, offsetY: -1 }),
      pixelLayer('bottomRight', { buffer: 'corner', width: 2, height: 2, offsetX: 2, offsetY: 2 }),
      pixelLayer('outside', { buffer: 'corner', width: 2, height: 2, offsetX: 5, offsetY: -4 }),
    ]);
    const result = compositeDocument(doc, buffersOf({ corner }));
    expect(straight(result)).toEqual([
      ...WHITE,
      ...CLEAR,
      ...CLEAR,
      ...CLEAR,
      ...CLEAR,
      ...CLEAR,
      ...CLEAR,
      ...CLEAR,
      ...RED,
    ]);
  });

  it('scales source alpha by an enabled mask and ignores a disabled one', () => {
    const build = (enabled: boolean) =>
      compositeDocument(
        documentOf(2, 1, [
          pixelLayer('bottom', { width: 2 }),
          pixelLayer('top', { width: 2, mask: { buffer: 'mask', enabled } }),
        ]),
        buffersOf({
          'bottom-pixels': solidRgba(2, 1, BLACK),
          'top-pixels': solidRgba(2, 1, WHITE),
          mask: maskValues([51, 255]),
        }),
      );
    const masked = build(true);
    // as = 1 · 1 · 51/255 = 0.2 → white at 20 % over black
    expectPremultiplied(premultipliedAt(masked, 0, 0), [0.2, 0.2, 0.2, 1]);
    expect(straight(masked)).toEqual([51, 51, 51, 255, ...WHITE]);
    expect(straight(build(false))).toEqual([...WHITE, ...WHITE]);
  });

  it('indexes the document-sized mask in document space, not layer space', () => {
    const doc = documentOf(3, 1, [
      pixelLayer('layer', { width: 1, offsetX: 2, mask: { buffer: 'mask', enabled: true } }),
    ]);
    const buffers = buffersOf({ 'layer-pixels': rgbaPixels([RED]), mask: maskValues([0, 0, 255]) });
    expect(straight(compositeDocument(doc, buffers))).toEqual([...CLEAR, ...CLEAR, ...RED]);
  });

  it('applies opacity 0.5', () => {
    const overBlack = twoPixelStack(BLACK, WHITE, { opacity: 0.5 });
    expectPremultiplied(premultipliedAt(overBlack, 0, 0), [0.5, 0.5, 0.5, 1]);
    expect(straight(overBlack)).toEqual([128, 128, 128, 255]);

    const doc = documentOf(1, 1, [pixelLayer('top', { opacity: 0.5 })]);
    const alone = compositeDocument(doc, buffersOf({ 'top-pixels': rgbaPixels([RED]) }));
    expectPremultiplied(premultipliedAt(alone, 0, 0), [0.5, 0, 0, 0.5]);
    expect(straight(alone)).toEqual([255, 0, 0, 128]);
  });

  it('skips hidden layers', () => {
    expect(straight(twoPixelStack(BLUE, RED, { visible: false }))).toEqual([...BLUE]);
  });

  it('returns a transparent buffer for an empty stack', () => {
    const result = compositeDocument(documentOf(2, 2, []), new Map());
    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(Array.from(result.premultiplied)).toEqual(new Array(16).fill(0));
    expect(straight(result)).toEqual(new Array(16).fill(0));
  });
});

describe('compositeDocument: rect option', () => {
  it('composites a sub-rectangle identical to the matching crop of the full result', () => {
    const doc = documentOf(4, 3, [
      pixelLayer('bottom', { width: 4, height: 3 }),
      pixelLayer('top', {
        width: 2,
        height: 2,
        offsetX: 1,
        offsetY: 1,
        blendMode: 'screen',
        opacity: 0.5,
      }),
    ]);
    const buffers = buffersOf({
      'bottom-pixels': solidRgba(4, 3, rgba8(BACKDROP_RGB8, 200)),
      'top-pixels': rgbaPixels([RED, GREEN, BLUE, [10, 20, 30, 40]]),
    });
    const full = compositeDocument(doc, buffers);
    const rect = { x: 1, y: 1, width: 3, height: 2 };
    const part = compositeDocument(doc, buffers, { rect });
    expect(part.width).toBe(3);
    expect(part.height).toBe(2);
    for (let y = 0; y < rect.height; y++) {
      for (let x = 0; x < rect.width; x++) {
        expect(premultipliedAt(part, x, y)).toEqual(premultipliedAt(full, x + rect.x, y + rect.y));
      }
    }
  });

  it('rejects a rect outside the canvas or with fractional values', () => {
    const doc = documentOf(2, 2, []);
    expect(() =>
      compositeDocument(doc, new Map(), { rect: { x: 1, y: 0, width: 2, height: 1 } }),
    ).toThrow(RangeError);
    expect(() =>
      compositeDocument(doc, new Map(), { rect: { x: 0.5, y: 0, width: 1, height: 1 } }),
    ).toThrow(RangeError);
  });
});

describe('compositeDocument: adjustment layers', () => {
  function adjustment(
    id: string,
    params: AdjustmentParams,
    overrides: Partial<Omit<AdjustmentLayer, 'kind' | 'id' | 'adjustment'>> = {},
  ): AdjustmentLayer {
    return { ...adjustmentLayer(id), adjustment: params, ...overrides };
  }

  function compositeOneBase(
    base: Rgba8,
    params: AdjustmentParams,
    adjustmentOverrides: Partial<Omit<AdjustmentLayer, 'kind' | 'id' | 'adjustment'>> = {},
    width = 1,
  ): CompositeResult {
    const doc = documentOf(width, 1, [
      pixelLayer('base', { width }),
      adjustment('adj', params, adjustmentOverrides),
    ]);
    const buffers = buffersOf({ 'base-pixels': solidRgba(width, 1, base) });
    return compositeDocument(doc, buffers);
  }

  it('measures Vignette from document pixel centers even for a nonzero-origin crop', () => {
    const doc = documentOf(4, 3, [
      pixelLayer('base', { width: 4, height: 3 }),
      adjustment('vignette', { type: 'vignette', params: { amount: 100 } }),
    ]);
    const buffers = buffersOf({ 'base-pixels': solidRgba(4, 3, [128, 255, 0, 123]) });
    const cropped = compositeDocument(doc, buffers, {
      rect: { x: 2, y: 1, width: 2, height: 2 },
    });
    expect(straight(cropped)).toEqual([
      128, 255, 0, 123, 80, 159, 0, 123, 93, 186, 0, 123, 0, 0, 0, 123,
    ]);
  });

  it('applies each of the four adjustment types to the composite below it', () => {
    const hsl = defaultHslParams();
    hsl.master.hue = 120;
    const levels = defaultLevelsParams();
    levels.rgb = { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 255, outWhite: 0 };
    const zeroCurve = [
      { x: 0, y: 0 },
      { x: 255, y: 0 },
    ];
    const curves = defaultCurvesParams();
    curves.rgb = zeroCurve;
    curves.r = zeroCurve;
    curves.g = zeroCurve;
    curves.b = zeroCurve;
    const exposure = defaultExposureParams();
    exposure.exposure = 1;

    const cases: [string, AdjustmentParams, Rgba8, number[]][] = [
      ['hsl', { type: 'hsl', params: hsl }, RED, [0, 255, 0, 255]],
      ['levels', { type: 'levels', params: levels }, [10, 128, 255, 255], [245, 127, 0, 255]],
      ['curves', { type: 'curves', params: curves }, [10, 128, 250, 255], [0, 0, 0, 255]],
      ['exposure', { type: 'exposure', params: exposure }, [64, 32, 16, 255], [128, 64, 32, 255]],
    ];
    for (const [label, params, base, expected] of cases) {
      expect(straight(compositeOneBase(base, params)), label).toEqual(expected);
    }
  });

  it('does not adjust layers above it', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 1;
    const grey: Rgba8 = [64, 64, 64, 255];
    const doc = documentOf(1, 1, [
      pixelLayer('base'),
      adjustment('adj', { type: 'exposure', params: exposure }),
      pixelLayer('top'),
    ]);
    const result = compositeDocument(
      doc,
      buffersOf({ 'base-pixels': rgbaPixels([RED]), 'top-pixels': rgbaPixels([grey]) }),
    );
    // The opaque top layer stays 64 grey; applying the adjustment above it would double it.
    expect(straight(result)).toEqual([...grey]);
  });

  it('adjusts straight colour but leaves alpha unchanged', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 1;
    const result = compositeOneBase([64, 32, 16, 128], { type: 'exposure', params: exposure });
    const alpha = 128 / 255;
    expectPremultiplied(premultipliedAt(result, 0, 0), [
      (alpha * 128) / 255,
      (alpha * 64) / 255,
      (alpha * 32) / 255,
      alpha,
    ]);
  });

  it('interpolates between the backdrop and the adjustment at opacity 0.5', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 1;
    const result = compositeOneBase(
      [64, 32, 16, 255],
      { type: 'exposure', params: exposure },
      {
        opacity: 0.5,
      },
    );
    expect(straight(result)).toEqual([96, 48, 24, 255]);
  });

  it('scales the adjustment per pixel by its document-space mask', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 1;
    const doc = documentOf(3, 1, [
      pixelLayer('base', { width: 3 }),
      adjustment(
        'adj',
        { type: 'exposure', params: exposure },
        {
          mask: { buffer: 'mask', enabled: true },
        },
      ),
    ]);
    const result = compositeDocument(
      doc,
      buffersOf({
        'base-pixels': solidRgba(3, 1, [64, 32, 16, 255]),
        mask: maskValues([0, 128, 255]),
      }),
    );
    const k = 128 / 255;
    expect(straight(result)).toEqual([
      64,
      32,
      16,
      255,
      Math.round(64 + 64 * k),
      Math.round(32 + 32 * k),
      Math.round(16 + 16 * k),
      255,
      128,
      64,
      32,
      255,
    ]);
  });

  it('blends the adjusted image against the unadjusted backdrop for non-normal modes', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 0.5;
    const result = compositeOneBase(
      [64, 32, 16, 255],
      { type: 'exposure', params: exposure },
      {
        blendMode: 'difference',
      },
    );
    const gain = Math.pow(2, 0.5);
    // difference(cb, ca) = ca - cb here; a normal-composite reading would instead output ca.
    expectPremultiplied(premultipliedAt(result, 0, 0), [
      ((gain - 1) * 64) / 255,
      ((gain - 1) * 32) / 255,
      ((gain - 1) * 16) / 255,
      1,
    ]);
  });

  it('skips a fully masked or zero-opacity adjustment without touching the backdrop', () => {
    const exposure = defaultExposureParams();
    exposure.exposure = 20;
    const zeroOpacity = compositeOneBase(
      [64, 32, 16, 255],
      { type: 'exposure', params: exposure },
      {
        opacity: 0,
      },
    );
    expect(straight(zeroOpacity)).toEqual([64, 32, 16, 255]);

    const doc = documentOf(1, 1, [
      pixelLayer('base'),
      adjustment(
        'adj',
        { type: 'exposure', params: exposure },
        {
          mask: { buffer: 'mask', enabled: true },
        },
      ),
    ]);
    const masked = compositeDocument(
      doc,
      buffersOf({ 'base-pixels': rgbaPixels([[64, 32, 16, 255]]), mask: maskValues([0]) }),
    );
    expect(straight(masked)).toEqual([64, 32, 16, 255]);
  });
});

describe('compositeDocument: groups', () => {
  it('Pass Through at opacity 1 without a mask is byte-identical to the ungrouped stack', () => {
    // Hand calculation: opaque Multiply red over opaque blue gives black; half-opacity
    // Normal green over black gives premultiplied green 0.5 at alpha 1 → byte 128.
    const groupedFixture = passThroughGroupedFixture();
    const grouped = compositeDocument(groupedFixture.doc, groupedFixture.buffers);
    const ungroupedFixture = passThroughUngroupedFixture();
    const ungrouped = compositeDocument(ungroupedFixture.doc, ungroupedFixture.buffers);
    expect(straight(grouped)).toEqual([0, 128, 0, 255]);
    expect(straight(ungrouped)).toEqual([0, 128, 0, 255]);
    expect(Array.from(grouped.premultiplied)).toEqual(Array.from(ungrouped.premultiplied));
    expect(straight(grouped)).toEqual(straight(ungrouped));
  });

  it('lets a Pass Through adjustment see document content below the group', () => {
    // Exposure +1 doubles (64, 32, 16) to (128, 64, 32) on both document pixels.
    const fixture = passThroughAdjustmentFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([
      128, 64, 32, 255, 128, 64, 32, 255,
    ]);
  });

  it('scopes an adjustment inside an isolated group to that group', () => {
    // The left pixel is the group's opaque grey child doubled to (128, 64, 32).
    // The right pixel has no group content, so an escaping adjustment would double it;
    // correct isolated scope leaves the document grey (64, 32, 16).
    const fixture = isolatedAdjustmentFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([
      128, 64, 32, 255, 64, 32, 16, 255,
    ]);
  });

  it('composites three nested groups with each isolated participation applied once', () => {
    // Innermost Screen group: half-alpha green over red gives orange (1, 0.5, 0).
    // The middle group isolates that opaque orange and participates in Multiply over
    // opaque blue; multiply(orange, blue) is black, so the final pixel is opaque black.
    const fixture = nestedGroupsFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([0, 0, 0, 255]);
  });

  it('applies an isolated group mask to the group as one source', () => {
    // Mask 128/255 over opaque blue: red = 128/255 and blue = 127/255.
    const fixture = maskedIsolatedGroupFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([128, 0, 127, 255]);
  });

  it('applies a Pass Through group mask by interpolating before and after', () => {
    // Here before is opaque blue and after is opaque red, so mask 128/255 gives
    // red = 128/255 and blue = 127/255 at alpha 1.
    const fixture = maskedPassThroughGroupFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([128, 0, 127, 255]);
  });

  it('interpolates premultiplied colour and alpha for translucent Pass Through participation', () => {
    // Backdrop alpha b = 128/255. Half-opacity red first produces after =
    // (red 1/2, blue 64/255, alpha 383/510). Group opacity 1/2 then lerps from
    // before = (0, 0, 128/255, 128/255), giving premultiplied
    // (1/4, 0, 32/85, 213/340).
    const fixture = translucentPassThroughFixture();
    const result = compositeDocument(fixture.doc, fixture.buffers);
    expectPremultiplied(premultipliedAt(result, 0, 0), [1 / 4, 0, 32 / 85, 213 / 340]);
    expect(straight(result)).toEqual([102, 0, 153, 160]);
  });

  it('treats locked as an editing flag with no compositing effect', () => {
    const doc = documentOf(1, 1, [
      pixelLayer('bottom'),
      { ...groupLayer('locked', [pixelLayer('top')]), locked: true },
    ]);
    const result = compositeDocument(
      doc,
      buffersOf({ 'bottom-pixels': rgbaPixels([BLUE]), 'top-pixels': rgbaPixels([RED]) }),
    );
    expect(straight(result)).toEqual([...RED]);
  });

  it('matches the full-composite crop for a sub-rectangle through groups and clipping', () => {
    const group = {
      ...groupLayer('isolated', [
        pixelLayer('inner', { width: 2, height: 2, offsetX: 1, offsetY: 1 }),
      ]),
      blendMode: 'normal' as const,
    };
    const doc = documentOf(4, 3, [
      pixelLayer('bottom', { width: 4, height: 3 }),
      group,
      pixelLayer('base', { width: 2, height: 2, offsetX: 1, offsetY: 1 }),
      pixelLayer('clip', {
        width: 2,
        height: 2,
        offsetX: 1,
        offsetY: 1,
        clipped: true,
        blendMode: 'screen',
        opacity: 0.75,
      }),
    ]);
    const buffers = buffersOf({
      'bottom-pixels': solidRgba(4, 3, GREY),
      'inner-pixels': solidRgba(2, 2, RED),
      'base-pixels': solidRgba(2, 2, BLUE),
      'clip-pixels': solidRgba(2, 2, GREEN),
    });
    const full = compositeDocument(doc, buffers);
    const rect = { x: 1, y: 1, width: 3, height: 2 };
    const part = compositeDocument(doc, buffers, { rect });
    for (let y = 0; y < rect.height; y++) {
      for (let x = 0; x < rect.width; x++) {
        expect(premultipliedAt(part, x, y)).toEqual(premultipliedAt(full, x + rect.x, y + rect.y));
      }
    }
  });
});

describe('compositeDocument: clipping', () => {
  it('scopes a clipped adjustment to its base layer only', () => {
    // The one-pixel base doubles from (64, 32, 16) to (128, 64, 32). The second
    // document pixel is outside the base alpha footprint and stays unadjusted.
    const fixture = clippedAdjustmentFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([
      128, 64, 32, 255, 64, 32, 16, 255,
    ]);
  });

  it('lets a clipped adjustment see the base and clipped layers below it', () => {
    // Half-opacity red source-atop over opaque blue makes straight purple
    // (0.5, 0, 0.5); exposure +1 doubles that inside the chain to opaque magenta.
    const fixture = clippedStackAdjustmentFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([255, 0, 255, 255]);
  });

  it('uses alpha-preserving source-atop compositing for clipped pixels', () => {
    // Opaque red replaces the colour inside a 128/255-alpha blue base but cannot
    // increase coverage: straight red at alpha 128.
    const fixture = clippedAlphaFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([255, 0, 0, 128]);
  });

  it('applies base opacity once to the whole clipping chain', () => {
    // The clipped opaque red first fills the base footprint. Only then does base
    // opacity 1/2 participate over opaque black, giving red 1/2 at alpha 1.
    const fixture = clippingBaseOpacityFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([128, 0, 0, 255]);
  });

  it('hides the whole clipping chain when its base is hidden', () => {
    const fixture = hiddenClippingBaseFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([...GREY]);
  });

  it('uses a group base coverage to constrain clipped layers', () => {
    // The group base covers only the left pixel. Clipped red appears there; the
    // right pixel remains the opaque black document layer.
    const fixture = groupClippingBaseFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([...RED, ...BLACK]);
  });

  it('treats a Pass Through group base as an isolated Normal clipping base', () => {
    // The base group is isolated for clipping, its opacity is not applied while
    // the chain is built, and the opaque red chain participates once at opacity
    // 1/2 over black → red 1/2 at alpha 1.
    const fixture = passThroughGroupClippingBaseFixture();
    expect(straight(compositeDocument(fixture.doc, fixture.buffers))).toEqual([128, 0, 0, 255]);
  });
});

describe('compositeDocument: invalid input', () => {
  it('rejects a visible clipped layer without an unclipped sibling below it', () => {
    const doc = documentOf(1, 1, [pixelLayer('clip', { clipped: true })]);
    expect(() => compositeDocument(doc, buffersOf({ 'clip-pixels': rgbaPixels([BLUE]) }))).toThrow(
      RangeError,
    );
  });

  it('skips hidden layers without resolving their content', () => {
    const doc = documentOf(1, 1, [
      { ...groupLayer('g', [pixelLayer('inside')]), visible: false },
      { ...adjustmentLayer('a'), visible: false },
      { ...pixelLayer('clip', { clipped: true }), visible: false },
    ]);
    expect(straight(compositeDocument(doc, new Map()))).toEqual([...CLEAR]);
  });

  it('rejects fractional offsets', () => {
    const doc = documentOf(1, 1, [pixelLayer('layer', { offsetX: 0.5 })]);
    expect(() => compositeDocument(doc, buffersOf({ 'layer-pixels': rgbaPixels([RED]) }))).toThrow(
      RangeError,
    );
  });

  it('rejects missing or mis-sized buffers', () => {
    const doc = documentOf(2, 1, [pixelLayer('layer', { width: 2 })]);
    expect(() => compositeDocument(doc, new Map())).toThrow(/missing/);
    expect(() => compositeDocument(doc, buffersOf({ 'layer-pixels': rgbaPixels([RED]) }))).toThrow(
      RangeError,
    );
    const masked = documentOf(2, 1, [
      pixelLayer('layer', { width: 2, mask: { buffer: 'mask', enabled: true } }),
    ]);
    const buffers = buffersOf({ 'layer-pixels': solidRgba(2, 1, RED), mask: maskValues([255]) });
    expect(() => compositeDocument(masked, buffers)).toThrow(RangeError);
  });
});

describe('compositeLayers', () => {
  it('composites an arbitrary flat list onto a transparent backdrop of the canvas size', () => {
    const layers = [
      pixelLayer('a', { opacity: 0.5 }),
      pixelLayer('b', { opacity: 0.5, offsetX: 1 }),
    ];
    const buffers = buffersOf({ 'a-pixels': rgbaPixels([BLUE]), 'b-pixels': rgbaPixels([RED]) });
    const result = compositeLayers(layers, buffers, { width: 2, height: 1 });
    expect(straight(result)).toEqual([0, 0, 255, 128, 255, 0, 0, 128]);
  });

  it('accepts Uint8Array pixel buffers', () => {
    const result = compositeLayers(
      [pixelLayer('a')],
      buffersOf({ 'a-pixels': Uint8Array.from([10, 20, 30, 255]) }),
      { width: 1, height: 1 },
    );
    expect(straight(result)).toEqual([10, 20, 30, 255]);
  });
});
