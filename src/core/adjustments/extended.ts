import type { Rgb } from './reference';

interface AmountParams {
  amount: number;
}

export interface SplitToneParams {
  /** Circular degrees, 0..360 (360 is equivalent to 0). */
  shadowHue: number;
  shadowAmount: number; // 0..100
  highlightHue: number;
  highlightAmount: number; // 0..100
}

interface ExtendedAdjustmentParamsByType {
  contrast: AmountParams; // -100..100
  highlights: AmountParams; // -100..100
  shadows: AmountParams; // -100..100
  lux: AmountParams; // 0..100
  warmth: AmountParams; // -100..100
  tint: AmountParams; // -100..100
  splitTone: SplitToneParams;
  fade: AmountParams; // 0..100
  vignette: AmountParams; // 0..100
}

export type ExtendedAdjustmentType = keyof ExtendedAdjustmentParamsByType;
export type ExtendedAdjustment = {
  [Type in ExtendedAdjustmentType]: { type: Type; params: ExtendedAdjustmentParamsByType[Type] };
}[ExtendedAdjustmentType];

/** Fresh identity settings per type. Split Tone starts with blue shadows and warm highlights. */
export function defaultExtendedAdjustment(type: ExtendedAdjustmentType): ExtendedAdjustment {
  if (type === 'splitTone') {
    return {
      type,
      params: defaultSplitToneParams(),
    };
  }
  return { type, params: { amount: 0 } };
}

export function defaultSplitToneParams(): SplitToneParams {
  return { shadowHue: 220, shadowAmount: 0, highlightHue: 45, highlightAmount: 0 };
}

export const EXTENDED_AMOUNT_MIN = {
  contrast: -100,
  highlights: -100,
  shadows: -100,
  lux: 0,
  warmth: -100,
  tint: -100,
  fade: 0,
  vignette: 0,
} as const satisfies Record<Exclude<ExtendedAdjustmentType, 'splitTone'>, number>;

export const EXTENDED_AMOUNT_MAX = 100;
export const SPLIT_TONE_HUE_MAX = 360;

/** Read the required fields with the caller's numeric and error policy. */
export function readExtendedAdjustment(
  type: ExtendedAdjustmentType,
  read: (key: string, min: number, max: number) => number,
): ExtendedAdjustment {
  if (type === 'splitTone') {
    return {
      type,
      params: {
        shadowHue: read('shadowHue', 0, SPLIT_TONE_HUE_MAX),
        shadowAmount: read('shadowAmount', 0, EXTENDED_AMOUNT_MAX),
        highlightHue: read('highlightHue', 0, SPLIT_TONE_HUE_MAX),
        highlightAmount: read('highlightAmount', 0, EXTENDED_AMOUNT_MAX),
      },
    };
  }
  return {
    type,
    params: { amount: read('amount', EXTENDED_AMOUNT_MIN[type], EXTENDED_AMOUNT_MAX) },
  };
}

export type MutableRgb = [number, number, number];

/**
 * Straight RGB floats in 0..255. Position is the pixel center in top-left-origin normalized
 * document coordinates. The caller reuses the RGB output tuple across pixels.
 */
export type ExtendedAdjustmentKernel = (
  r: number,
  g: number,
  b: number,
  x: number,
  y: number,
  out: MutableRgb,
) => void;

const RED_LUMA = 0.2126;
const GREEN_LUMA = 0.7152;
const BLUE_LUMA = 0.0722;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Rec. 709 weights on the straight RGB channel values, with an exact neutral axis. */
function luminance(r: number, g: number, b: number): number {
  return g + RED_LUMA * (r - g) + BLUE_LUMA * (b - g);
}

/** Store straight RGB without intermediate rounding. */
function writeRgb(out: MutableRgb, r: number, g: number, b: number): void {
  out[0] = clamp(r, 0, 255);
  out[1] = clamp(g, 0, 255);
  out[2] = clamp(b, 0, 255);
}

function shiftRgb(red: number, green: number, blue: number): ExtendedAdjustmentKernel {
  return (r, g, b, _x, _y, out) => writeRgb(out, r + red, g + green, b + blue);
}

/** Use up to 30% of black/white headroom, weighted by squared luma or its inverse. */
function prepareTonalShift(amount: number, highlights: boolean): ExtendedAdjustmentKernel {
  const target = amount >= 0 ? 1 : 0;
  const strength = 255 * 0.3 * Math.abs(amount);
  return (r, g, b, _x, _y, out) => {
    const luma = luminance(r, g, b) / 255;
    const weight = highlights ? luma : 1 - luma;
    const delta = strength * weight ** 2 * (target - luma);
    writeRgb(out, r + delta, g + delta, b + delta);
  };
}

function applyLux(r: number, g: number, b: number, amount: number, out: MutableRgb): void {
  const originalLuma = luminance(r, g, b);
  const t = originalLuma / 255;
  const inv = 1 - t;
  const midtones = 16 * t ** 2 * inv ** 2;
  const shadowLift = 0.8 * t * inv ** 3;
  const contrast = 0.25 * (t - 0.5) * midtones;
  const highlightRollOff = 0.35 * t ** 4 * inv;
  const mappedLuma = 255 * clamp(t + amount * (shadowLift + contrast - highlightRollOff), 0, 1);

  // Increase modest midtone chroma more than highly saturated colors, then fit the
  // offsets around the new luma into gamut with one common scale, preserving hue.
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  const highOffset = high - originalLuma;
  const lowOffset = originalLuma - low;
  const boost = 1 + 0.25 * amount * midtones * (1 - (high - low) / 255);
  const scale = Math.min(
    boost,
    highOffset > 0 ? (255 - mappedLuma) / highOffset : Infinity,
    lowOffset > 0 ? mappedLuma / lowOffset : Infinity,
  );
  writeRgb(
    out,
    mappedLuma + (r - originalLuma) * scale,
    mappedLuma + (g - originalLuma) * scale,
    mappedLuma + (b - originalLuma) * scale,
  );
}

/** Unit HSV hue (S=V=1), centered around its luma so tint offsets carry no luma. */
export function tintVector(hue: number): Rgb {
  const sector = (((hue % 360) + 360) % 360) / 60;
  const secondary = 1 - Math.abs((sector % 2) - 1);
  const r = sector < 1 || sector >= 5 ? 1 : sector < 2 || sector >= 4 ? secondary : 0;
  const g = sector >= 1 && sector < 3 ? 1 : sector < 1 || sector < 4 ? secondary : 0;
  const b = sector >= 3 && sector < 5 ? 1 : sector >= 2 ? secondary : 0;
  const luma = luminance(r, g, b);
  return [r - luma, g - luma, b - luma];
}

function prepareSplitTone(params: SplitToneParams): ExtendedAdjustmentKernel {
  const shadowAmount = clamp(params.shadowAmount / 100, 0, 1);
  const highlightAmount = clamp(params.highlightAmount / 100, 0, 1);
  const [sr, sg, sb] = tintVector(params.shadowHue);
  const [hr, hg, hb] = tintVector(params.highlightHue);
  return (r, g, b, _x, _y, out) => {
    const luma = luminance(r, g, b) / 255;
    const headroom = 255 * luma * (1 - luma);
    const shadows = shadowAmount * headroom * (1 - luma);
    const highlights = highlightAmount * headroom * luma;
    writeRgb(
      out,
      r + sr * shadows + hr * highlights,
      g + sg * shadows + hg * highlights,
      b + sb * shadows + hb * highlights,
    );
  };
}

function fadeChannel(value: number, amount: number): number {
  // Lift black by up to 25% of the range, fading the lift quadratically to zero at white.
  return value + 255 * 0.25 * amount * (1 - value / 255) ** 2;
}

function applyVignette(
  r: number,
  g: number,
  b: number,
  x: number,
  y: number,
  amount: number,
  out: MutableRgb,
): void {
  // An ellipse fitted to the document, with smoothstep on squared radius from 0.25 to 1.
  const radiusSquared = (2 * x - 1) ** 2 + (2 * y - 1) ** 2;
  const falloff = clamp((radiusSquared - 0.25) / 0.75, 0, 1);
  const gain = 1 - amount * falloff ** 2 * (3 - 2 * falloff);
  writeRgb(out, r * gain, g * gain, b * gain);
}

const identityKernel: ExtendedAdjustmentKernel = (r, g, b, _x, _y, out) => writeRgb(out, r, g, b);

/** Clamp control strengths and precompute per-adjustment constants before entering a pixel loop. */
export function prepareExtendedAdjustment(
  adjustment: ExtendedAdjustment,
): ExtendedAdjustmentKernel {
  if (adjustment.type === 'splitTone') return prepareSplitTone(adjustment.params);
  const amount = clamp(adjustment.params.amount / 100, -1, 1);
  if (amount === 0) return identityKernel;
  const positiveAmount = Math.max(0, amount);
  switch (adjustment.type) {
    case 'contrast': {
      const gain = 1 + amount;
      const bias = 127.5 * (1 - gain);
      return (r, g, b, _x, _y, out) =>
        writeRgb(out, r * gain + bias, g * gain + bias, b * gain + bias);
    }
    case 'highlights':
      return prepareTonalShift(amount, true);
    case 'shadows':
      return prepareTonalShift(amount, false);
    case 'lux':
      return (r, g, b, _x, _y, out) => applyLux(r, g, b, positiveAmount, out);
    case 'warmth': {
      // Shift toward red/away from blue. Green compensates to keep luma constant before clipping.
      const offset = 255 * 0.15 * amount;
      return shiftRgb(offset, (-offset * (RED_LUMA - BLUE_LUMA)) / GREEN_LUMA, -offset);
    }
    case 'tint': {
      // Positive values favor magenta; green moves in the opposite direction to balance luma.
      const offset = 255 * 0.15 * amount;
      return shiftRgb(offset, (-offset * (RED_LUMA + BLUE_LUMA)) / GREEN_LUMA, offset);
    }
    case 'fade':
      return (r, g, b, _x, _y, out) => {
        writeRgb(
          out,
          fadeChannel(r, positiveAmount),
          fadeChannel(g, positiveAmount),
          fadeChannel(b, positiveAmount),
        );
      };
    case 'vignette':
      return (r, g, b, x, y, out) => applyVignette(r, g, b, x, y, positiveAmount, out);
  }
}

/**
 * Apply an extended adjustment to one complete, tightly packed document in straight RGBA8.
 * Round once at the output, copy alpha verbatim, and keep the input untouched.
 */
export function adjustExtendedBlock(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  adjustment: ExtendedAdjustment,
): Uint8ClampedArray {
  if (!Number.isSafeInteger(width) || width <= 0 || pixels.length % (width * 4) !== 0) {
    throw new RangeError('Pixel block must contain complete RGBA rows of positive integer width');
  }

  const height = pixels.length / (width * 4);
  const kernel = prepareExtendedAdjustment(adjustment);
  const rgb: MutableRgb = [0, 0, 0];
  const out = new Uint8ClampedArray(pixels.length);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    const ny = (y + 0.5) / height;
    for (let x = 0; x < width; x++, offset += 4) {
      kernel(pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!, (x + 0.5) / width, ny, rgb);
      out[offset] = Math.round(rgb[0]);
      out[offset + 1] = Math.round(rgb[1]);
      out[offset + 2] = Math.round(rgb[2]);
      out[offset + 3] = pixels[offset + 3]!;
    }
  }
  return out;
}
