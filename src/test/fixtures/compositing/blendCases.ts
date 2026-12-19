// Hand-computed blend results for one backdrop/source colour pair, used to
// check every blend mode through the compositor.
//
// Backdrop colour cb = (51, 102, 204)/255 = (0.2, 0.4, 0.8)
// Source colour   cs = (153, 255, 0)/255  = (0.6, 1.0, 0.0)

import type { BlendMode } from '../../../core/document/types';
import type { Rgba8 } from './builders';

export type Rgb = readonly [number, number, number];

export const BACKDROP_RGB8: Rgb = [51, 102, 204];
export const SOURCE_RGB8: Rgb = [153, 255, 0];
export const BACKDROP_RGB: Rgb = [0.2, 0.4, 0.8];
export const SOURCE_RGB: Rgb = [0.6, 1, 0];

/** Semi-transparent case alphas: backdrop 102/255 = 0.4, source 153/255 = 0.6. */
export const SEMI_BACKDROP_ALPHA8 = 102;
export const SEMI_SOURCE_ALPHA8 = 153;

export function rgba8(rgb: Rgb, alpha: number): Rgba8 {
  return [rgb[0], rgb[1], rgb[2], alpha];
}

/** B(cb, cs) per channel, worked out by hand from the W3C formulas. */
export const EXPECTED_BLEND: Record<BlendMode, Rgb> = {
  normal: [0.6, 1, 0],
  // cb·cs
  multiply: [0.12, 0.4, 0],
  // cb + cs − cb·cs
  screen: [0.68, 1, 0.8],
  // cb ≤ 0.5 ? cs·2cb : screen(cs, 2cb − 1) → 0.6·0.4, 1·0.8, screen(0, 0.6)
  overlay: [0.24, 0.8, 0.6],
  // ch0: cs > 0.5, cb ≤ 0.25 → d = ((16·0.2 − 12)·0.2 + 4)·0.2 = 0.448, 0.2 + 0.2·0.248
  // ch1: cs = 1, d = √0.4 → √0.4; ch2: cs = 0 → 0.8 − 0.8·0.2
  'soft-light': [0.2496, Math.sqrt(0.4), 0.64],
  // ch0: screen(0.2, 0.2) = 0.36; ch1: screen(0.4, 1) = 1; ch2: multiply(0.8, 0) = 0
  'hard-light': [0.36, 1, 0],
  darken: [0.2, 0.4, 0],
  lighten: [0.6, 1, 0.8],
  // ch0: 0.2 / 0.4; ch1: cs = 1 → 1; ch2: 0.8 / 1
  'color-dodge': [0.5, 1, 0.8],
  // ch0: 1 − min(1, 0.8/0.6) = 0; ch1: 1 − 0.6/1; ch2: cs = 0 → 0
  'color-burn': [0, 0.4, 0],
  difference: [0.4, 0.6, 0.8],
  // cb + cs − 2·cb·cs
  exclusion: [0.56, 0.6, 0.8],
};

/**
 * Semi-over-semi expectation (premultiplied), with as = 0.6 and ab = 0.4:
 * co_p = cs·0.6·0.6 + cb·0.4·0.4 + 0.6·0.4·B = 0.36·cs + 0.16·cb + 0.24·B, ao = 0.76.
 */
export function expectedSemi(mode: BlendMode): readonly [number, number, number, number] {
  const b = EXPECTED_BLEND[mode];
  const channel = (i: 0 | 1 | 2): number =>
    0.36 * SOURCE_RGB[i] + 0.16 * BACKDROP_RGB[i] + 0.24 * b[i];
  return [channel(0), channel(1), channel(2), 0.76];
}
