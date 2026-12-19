// Colour conversions for the colour picker and the Eyedropper (pure, no DOM).
//
// RGB is 8-bit (0–255 per channel). HSB is H 0–360 (degrees), S and B 0–100 (percent) as
// unrounded floats: `rgbToHsb` keeps full precision so that `hsbToRgb(rgbToHsb(c))` returns `c`
// exactly for every 8-bit colour. Round only for display (`roundHsb`).

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Hsb {
  /** Hue in degrees, [0, 360). 360 is accepted as input and means 0. */
  h: number;
  /** Saturation in percent, [0, 100]. */
  s: number;
  /** Brightness (value) in percent, [0, 100]. */
  b: number;
}

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

function clampTo(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** One channel rounded to an integer in 0–255 (NaN → 0). */
export function clampChannel(value: number): number {
  return Math.round(clampTo(value, 0, 255));
}

/** Every channel rounded and clamped to 0–255. */
export function clampRgb(rgb: Rgb): Rgb {
  return { r: clampChannel(rgb.r), g: clampChannel(rgb.g), b: clampChannel(rgb.b) };
}

/** Hue wrapped into [0, 360), saturation and brightness clamped to [0, 100]. */
export function clampHsb(hsb: Hsb): Hsb {
  const h = Number.isFinite(hsb.h) ? ((hsb.h % 360) + 360) % 360 : 0;
  return { h, s: clampTo(hsb.s, 0, 100), b: clampTo(hsb.b, 0, 100) };
}

/**
 * Parses `#rgb` or `#rrggbb` (case-insensitive, the `#` optional, surrounding whitespace
 * ignored). Shorthand digits are doubled (`#f80` = `#ff8800`). Returns null on anything else.
 */
export function parseHex(text: string): Rgb | null {
  const match = HEX.exec(text.trim());
  if (!match) return null;
  let digits = match[1]!;
  if (digits.length === 3) digits = [...digits].map((d) => d + d).join('');
  const value = Number.parseInt(digits, 16);
  return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
}

/** Lower-case `#rrggbb` of the clamped, rounded colour. */
export function formatHex(rgb: Rgb): string {
  const { r, g, b } = clampRgb(rgb);
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * RGB → HSB without rounding. Greys have no hue (and black no saturation): those components
 * come from `fallback` when given (so the picker keeps its hue while passing through grey),
 * else 0.
 */
export function rgbToHsb(rgb: Rgb, fallback?: Hsb): Hsb {
  const { r, g, b } = clampRgb(rgb);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const brightness = (max / 255) * 100;
  if (max === 0) return { h: fallback?.h ?? 0, s: fallback?.s ?? 0, b: 0 };
  const saturation = (delta / max) * 100;
  if (delta === 0) return { h: fallback?.h ?? 0, s: 0, b: brightness };
  let sector: number;
  if (max === r) sector = (g - b) / delta;
  else if (max === g) sector = (b - r) / delta + 2;
  else sector = (r - g) / delta + 4;
  const h = (((sector * 60) % 360) + 360) % 360;
  return { h, s: saturation, b: brightness };
}

/** HSB → 8-bit RGB (inputs clamped, hue wrapped), each channel rounded half up. */
export function hsbToRgb(hsb: Hsb): Rgb {
  const { h, s, b } = clampHsb(hsb);
  const v = (b / 100) * 255;
  const chroma = v * (s / 100);
  const sector = h / 60;
  const x = chroma * (1 - Math.abs((sector % 2) - 1));
  const m = v - chroma;
  let rgb: [number, number, number];
  if (sector < 1) rgb = [chroma, x, 0];
  else if (sector < 2) rgb = [x, chroma, 0];
  else if (sector < 3) rgb = [0, chroma, x];
  else if (sector < 4) rgb = [0, x, chroma];
  else if (sector < 5) rgb = [x, 0, chroma];
  else rgb = [chroma, 0, x];
  return { r: clampChannel(rgb[0] + m), g: clampChannel(rgb[1] + m), b: clampChannel(rgb[2] + m) };
}

/** HSB rounded to whole degrees and percent for display (a rounded 360 shows as 0). */
export function roundHsb(hsb: Hsb): Hsb {
  const { h, s, b } = clampHsb(hsb);
  return { h: Math.round(h) % 360, s: Math.round(s), b: Math.round(b) };
}
