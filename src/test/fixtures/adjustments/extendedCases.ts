import type {
  ExtendedAdjustment,
  ExtendedAdjustmentType,
} from '../../../core/adjustments/extended';

interface AdjustmentCase {
  adjustment: ExtendedAdjustment;
  width: number;
  input: readonly number[];
  expected: readonly number[];
}

/**
 * Straight RGBA8 samples with results calculated from each kernel's formula.
 * The first pixel in each case is transparent and still exercises the straight RGB maths.
 */
export const EXTENDED_ADJUSTMENT_CASES: Record<ExtendedAdjustmentType, AdjustmentCase> = {
  contrast: {
    adjustment: { type: 'contrast', params: { amount: 100 } },
    width: 2,
    input: [64, 128, 192, 0, 0, 255, 127, 255],
    // gain=2: 2·64−127.5=0.5, 2·128−127.5=128.5, 2·127−127.5=126.5.
    expected: [1, 129, 255, 0, 0, 255, 127, 255],
  },
  highlights: {
    adjustment: { type: 'highlights', params: { amount: 100 } },
    width: 3,
    input: [204, 204, 204, 0, 0, 0, 0, 123, 255, 255, 255, 255],
    // luma=0.8: shift=255·0.3·0.8²·(1−0.8)=9.792. Black and white are fixed.
    expected: [214, 214, 214, 0, 0, 0, 0, 123, 255, 255, 255, 255],
  },
  shadows: {
    adjustment: { type: 'shadows', params: { amount: 100 } },
    width: 3,
    input: [51, 51, 51, 0, 0, 0, 0, 123, 255, 255, 255, 255],
    // luma=0.2: shift=255·0.3·0.8²·0.8=39.168. Black gets the maximum lift of 76.5.
    expected: [90, 90, 90, 0, 77, 77, 77, 123, 255, 255, 255, 255],
  },
  lux: {
    adjustment: { type: 'lux', params: { amount: 100 } },
    width: 4,
    input: [51, 51, 51, 0, 224, 224, 224, 123, 0, 0, 0, 255, 255, 255, 255, 255],
    // At t=0.2, midtones=0.4096 and lift+contrast−rolloff=0.08192−0.03072−0.000448.
    // Input 224 rolls off to ~222.26. Zero chroma and the endpoints stay neutral.
    expected: [64, 64, 64, 0, 222, 222, 222, 123, 0, 0, 0, 255, 255, 255, 255, 255],
  },
  warmth: {
    adjustment: { type: 'warmth', params: { amount: 100 } },
    width: 2,
    input: [128, 128, 128, 0, 255, 0, 0, 255],
    // R+38.25, B−38.25, G−(38.25·0.1404/0.7152)≈G−7.51.
    expected: [166, 120, 90, 0, 255, 0, 0, 255],
  },
  tint: {
    adjustment: { type: 'tint', params: { amount: 100 } },
    width: 2,
    input: [128, 128, 128, 0, 255, 0, 255, 255],
    // R and B +38.25; G−(38.25·0.2848/0.7152)≈G−15.23.
    expected: [166, 113, 166, 0, 255, 0, 255, 255],
  },
  splitTone: {
    adjustment: {
      type: 'splitTone',
      params: { shadowHue: 0, shadowAmount: 100, highlightHue: 240, highlightAmount: 100 },
    },
    width: 4,
    input: [85, 85, 85, 0, 170, 170, 170, 123, 0, 0, 0, 255, 255, 255, 255, 255],
    // At t=1/3, red weight=37.78 and blue weight=18.89 bytes. At t=2/3 these swap.
    // Add red (0.7874,−0.2126,−0.2126)·red weight and blue
    // (−0.0722,−0.0722,0.9278)·blue weight to each channel before rounding.
    expected: [113, 76, 94, 0, 182, 163, 201, 123, 0, 0, 0, 255, 255, 255, 255, 255],
  },
  fade: {
    adjustment: { type: 'fade', params: { amount: 100 } },
    width: 2,
    input: [0, 85, 255, 0, 0, 255, 0, 255],
    // The lift is 63.75 at black, 63.75·(2/3)²≈28.33 at 85, and 0 at white.
    expected: [64, 113, 255, 0, 64, 255, 64, 255],
  },
  vignette: {
    adjustment: { type: 'vignette', params: { amount: 100 } },
    width: 4,
    input: [128, 255, 0, 0, 128, 255, 0, 72, 128, 255, 0, 123, 128, 255, 0, 255],
    // x=0.125 and 0.875 give t=5/12, gain=1−325/864. Inner pixels are unchanged.
    expected: [80, 159, 0, 0, 128, 255, 0, 72, 128, 255, 0, 123, 80, 159, 0, 255],
  },
};
