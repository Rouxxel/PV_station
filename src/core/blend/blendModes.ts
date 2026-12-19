// CPU reference for the separable blend functions B(cb, cs) of W3C Compositing
// and Blending Level 1. Inputs are un-premultiplied channel values in [0,1];
// alpha and compositing are handled by the compositor, not here.

import type { BlendMode } from '../document/types';

export type BlendFunction = (cb: number, cs: number) => number;
export type Rgb = readonly [number, number, number];

const multiply: BlendFunction = (cb, cs) => cb * cs;

const screen: BlendFunction = (cb, cs) => cb + cs - cb * cs;

const hardLight: BlendFunction = (cb, cs) =>
  cs <= 0.5 ? multiply(cb, 2 * cs) : screen(cb, 2 * cs - 1);

const softLight: BlendFunction = (cb, cs) => {
  if (cs <= 0.5) {
    return cb - (1 - 2 * cs) * cb * (1 - cb);
  }
  const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
  return cb + (2 * cs - 1) * (d - cb);
};

const colorDodge: BlendFunction = (cb, cs) => {
  if (cb === 0) return 0;
  if (cs === 1) return 1;
  return Math.min(1, cb / (1 - cs));
};

const colorBurn: BlendFunction = (cb, cs) => {
  if (cb === 1) return 1;
  if (cs === 0) return 0;
  return 1 - Math.min(1, (1 - cb) / cs);
};

export const BLEND_FUNCTIONS: Readonly<Record<BlendMode, BlendFunction>> = {
  normal: (_cb, cs) => cs,
  multiply,
  screen,
  // Overlay is Hard Light with backdrop and source swapped.
  overlay: (cb, cs) => hardLight(cs, cb),
  'soft-light': softLight,
  'hard-light': hardLight,
  darken: (cb, cs) => Math.min(cb, cs),
  lighten: (cb, cs) => Math.max(cb, cs),
  'color-dodge': colorDodge,
  'color-burn': colorBurn,
  difference: (cb, cs) => Math.abs(cb - cs),
  exclusion: (cb, cs) => cb + cs - 2 * cb * cs,
};

export function blendChannel(mode: BlendMode, cb: number, cs: number): number {
  return BLEND_FUNCTIONS[mode](cb, cs);
}

export function blendRgb(mode: BlendMode, cb: Rgb, cs: Rgb): [number, number, number] {
  const fn = BLEND_FUNCTIONS[mode];
  return [fn(cb[0], cs[0]), fn(cb[1], cs[1]), fn(cb[2], cs[2])];
}
