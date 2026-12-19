import { describe, expect, it } from 'vitest';
import {
  clampHsb,
  clampRgb,
  formatHex,
  hsbToRgb,
  parseHex,
  rgbToHsb,
  roundHsb,
  type Rgb,
} from './convert';

/** Deterministic 32-bit PRNG (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleColours(): Rgb[] {
  const colours: Rgb[] = [];
  for (let v = 0; v < 256; v++) colours.push({ r: v, g: v, b: v });
  const random = seeded(0x5eed);
  const channel = () => Math.floor(random() * 256);
  for (let i = 0; i < 1000; i++) colours.push({ r: channel(), g: channel(), b: channel() });
  return colours;
}

const COLOURS = sampleColours();

describe('round trips', () => {
  it('covers 256 greys and 1000 seeded random colours', () => {
    expect(COLOURS).toHaveLength(1256);
  });

  it('hex: format → parse returns the colour', () => {
    const failures = COLOURS.filter((c) => {
      const hex = formatHex(c);
      const back = parseHex(hex);
      return (
        !/^#[0-9a-f]{6}$/.test(hex) ||
        back === null ||
        back.r !== c.r ||
        back.g !== c.g ||
        back.b !== c.b ||
        formatHex(parseHex(hex.toUpperCase())!) !== hex
      );
    });
    expect(failures).toEqual([]);
  });

  it('HSB: rgb → hsb → rgb returns the colour exactly', () => {
    const failures = COLOURS.filter((c) => {
      const back = hsbToRgb(rgbToHsb(c));
      return back.r !== c.r || back.g !== c.g || back.b !== c.b;
    });
    expect(failures).toEqual([]);
  });

  it('HSB stays in range', () => {
    const failures = COLOURS.filter((c) => {
      const { h, s, b } = rgbToHsb(c);
      return h < 0 || h >= 360 || s < 0 || s > 100 || b < 0 || b > 100;
    });
    expect(failures).toEqual([]);
  });
});

describe('parseHex', () => {
  it('accepts #rgb and #rrggbb in any case, with or without #', () => {
    expect(parseHex('#f80')).toEqual({ r: 255, g: 136, b: 0 });
    expect(parseHex('#FF8800')).toEqual({ r: 255, g: 136, b: 0 });
    expect(parseHex('ff8800')).toEqual({ r: 255, g: 136, b: 0 });
    expect(parseHex('  #aBc  ')).toEqual({ r: 170, g: 187, b: 204 });
  });

  it('rejects anything else', () => {
    for (const text of ['', '#', '#ff', '#ffff', '#fffffff', '#ggg', 'red', '#ff880080', '# fff']) {
      expect(parseHex(text), text).toBeNull();
    }
  });
});

describe('conversions', () => {
  it('maps the primaries and greys', () => {
    expect(rgbToHsb({ r: 255, g: 0, b: 0 })).toEqual({ h: 0, s: 100, b: 100 });
    expect(rgbToHsb({ r: 0, g: 255, b: 0 })).toEqual({ h: 120, s: 100, b: 100 });
    expect(rgbToHsb({ r: 0, g: 0, b: 255 })).toEqual({ h: 240, s: 100, b: 100 });
    expect(rgbToHsb({ r: 0, g: 0, b: 0 })).toEqual({ h: 0, s: 0, b: 0 });
    expect(hsbToRgb({ h: 60, s: 100, b: 100 })).toEqual({ r: 255, g: 255, b: 0 });
    expect(hsbToRgb({ h: 300, s: 50, b: 50 })).toEqual({ r: 128, g: 64, b: 128 });
  });

  it('keeps the fallback hue for greys and the fallback saturation for black', () => {
    const previous = { h: 200, s: 40, b: 70 };
    expect(rgbToHsb({ r: 128, g: 128, b: 128 }, previous)).toMatchObject({ h: 200, s: 0 });
    expect(rgbToHsb({ r: 0, g: 0, b: 0 }, previous)).toEqual({ h: 200, s: 40, b: 0 });
    expect(rgbToHsb({ r: 255, g: 0, b: 0 }, previous).h).toBe(0);
  });

  it('clamps out-of-range input and wraps the hue', () => {
    expect(clampRgb({ r: -4, g: 300, b: 12.6 })).toEqual({ r: 0, g: 255, b: 13 });
    expect(clampRgb({ r: Number.NaN, g: 0, b: 0 }).r).toBe(0);
    expect(clampHsb({ h: 360, s: 120, b: -5 })).toEqual({ h: 0, s: 100, b: 0 });
    expect(clampHsb({ h: -30, s: 50, b: 50 }).h).toBe(330);
    expect(hsbToRgb({ h: 360, s: 100, b: 100 })).toEqual({ r: 255, g: 0, b: 0 });
    expect(formatHex({ r: 300, g: -1, b: 15.4 })).toBe('#ff000f');
  });

  it('rounds HSB for display', () => {
    expect(roundHsb({ h: 359.7, s: 49.5, b: 0.4 })).toEqual({ h: 0, s: 50, b: 0 });
  });
});
