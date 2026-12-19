// Adjustment parameter types and their identity defaults.

export interface HslRange {
  hue: number; // -180..180
  saturation: number; // -100..100
  lightness: number; // -100..100
}

export type HslRangeName = 'reds' | 'yellows' | 'greens' | 'cyans' | 'blues' | 'magentas';

export interface HslParams {
  master: HslRange;
  ranges: Record<HslRangeName, HslRange>;
}

export interface CurvePoint {
  x: number; // 0..255
  y: number; // 0..255
}

/** Each channel holds 2..16 points with strictly increasing `x`. */
export interface CurvesParams {
  rgb: CurvePoint[];
  r: CurvePoint[];
  g: CurvePoint[];
  b: CurvePoint[];
}

export interface LevelsChannel {
  inBlack: number;
  inWhite: number;
  gamma: number; // 0.1..9.99
  outBlack: number;
  outWhite: number;
}

export interface LevelsParams {
  rgb: LevelsChannel;
  r: LevelsChannel;
  g: LevelsChannel;
  b: LevelsChannel;
}

export interface ExposureParams {
  exposure: number; // -20..20 EV
  offset: number; // -0.5..0.5
  gamma: number; // 0.01..9.99
}

export type AdjustmentType = 'hsl' | 'curves' | 'levels' | 'exposure';

// Defaults are factories so callers never share (and accidentally mutate) one object tree.

function identityHslRange(): HslRange {
  return { hue: 0, saturation: 0, lightness: 0 };
}

export function defaultHslParams(): HslParams {
  return {
    master: identityHslRange(),
    ranges: {
      reds: identityHslRange(),
      yellows: identityHslRange(),
      greens: identityHslRange(),
      cyans: identityHslRange(),
      blues: identityHslRange(),
      magentas: identityHslRange(),
    },
  };
}

function identityCurve(): CurvePoint[] {
  return [
    { x: 0, y: 0 },
    { x: 255, y: 255 },
  ];
}

export function defaultCurvesParams(): CurvesParams {
  return { rgb: identityCurve(), r: identityCurve(), g: identityCurve(), b: identityCurve() };
}

function identityLevelsChannel(): LevelsChannel {
  return { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 0, outWhite: 255 };
}

export function defaultLevelsParams(): LevelsParams {
  return {
    rgb: identityLevelsChannel(),
    r: identityLevelsChannel(),
    g: identityLevelsChannel(),
    b: identityLevelsChannel(),
  };
}

export function defaultExposureParams(): ExposureParams {
  return { exposure: 0, offset: 0, gamma: 1 };
}
