// GLSL ES 3.00 source for one adjustment layer applied to the accumulated backdrop.
//
// Architecture §3 adjustment step, evaluated per document pixel in the premultiplied workspace:
//   ca   = f(cb)                    — on un-premultiplied straight colour
//   k    = opacity · maskValue
//   co_p = lerp(cb_p, ab · B(cb, ca), k)
//   ao   = ab
// The blend functions are spliced verbatim from the compositor shader so the two passes cannot
// drift apart. Curves uses four 256×1 r8 LUT textures containing the exact `buildCurveLut` bytes;
// HSL, Levels and Exposure mirror `core/adjustments/reference.ts` in floating point.

import type { HslRangeName } from '../../core/adjustments/types.ts';
import type { AdjustmentParams } from '../../core/document/types.ts';
import { COMPOSITE_FRAGMENT_SHADER } from './composite.glsl.ts';

/** Integer passed as `u_adjustmentType` for each adjustment type. */
export const ADJUSTMENT_TYPE_INDEX: Readonly<Record<AdjustmentParams['type'], number>> =
  Object.freeze({
    hsl: 0,
    curves: 1,
    levels: 2,
    exposure: 3,
    contrast: 4,
    highlights: 5,
    shadows: 6,
    lux: 7,
    warmth: 8,
    tint: 9,
    splitTone: 10,
    fade: 11,
    vignette: 12,
  });

/** Uniform names of the six HSL range vec3s, keyed like `HslParams.ranges`. */
export const HSL_RANGE_UNIFORM: Readonly<Record<HslRangeName, string>> = Object.freeze({
  reds: 'u_hslReds',
  yellows: 'u_hslYellows',
  greens: 'u_hslGreens',
  cyans: 'u_hslCyans',
  blues: 'u_hslBlues',
  magentas: 'u_hslMagentas',
});

function blendFunctionsGlsl(): string {
  const start = COMPOSITE_FRAGMENT_SHADER.indexOf('float multiplyB');
  const end = COMPOSITE_FRAGMENT_SHADER.indexOf('void main');
  if (start < 0 || end < start) {
    throw new Error('composite.glsl.ts no longer exposes its blend functions to adjustments');
  }
  return COMPOSITE_FRAGMENT_SHADER.slice(start, end);
}

/**
 * Fragment shader for one adjustment layer, drawn with the fullscreen triangle into a
 * document-sized target. `u_backdrop` and the target are premultiplied; mask and curve LUTs are
 * unorm8 textures whose texel values are already the CPU reference bytes divided by 255.
 */
export const ADJUSTMENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_backdrop;   // premultiplied, document-sized
uniform sampler2D u_mask;       // r8, document-sized (1x1 white when u_hasMask is false)
uniform bool u_hasMask;
uniform float u_opacity;
uniform int u_mode;             // BLEND_MODE_INDEX
uniform int u_adjustmentType;   // ADJUSTMENT_TYPE_INDEX

// Curves: 256x1 r8 LUTs, in application order master-then-channel.
uniform sampler2D u_curveRgb;
uniform sampler2D u_curveR;
uniform sampler2D u_curveG;
uniform sampler2D u_curveB;

// HSL: vec3(hue, saturation, lightness), master plus the six ranges.
uniform vec3 u_hslMaster;
uniform vec3 u_hslReds;
uniform vec3 u_hslYellows;
uniform vec3 u_hslGreens;
uniform vec3 u_hslCyans;
uniform vec3 u_hslBlues;
uniform vec3 u_hslMagentas;

// Levels: vec4(inBlack, inWhite, gamma, unused) + vec2(outBlack, outWhite), master then channel.
uniform vec4 u_levelsRgbIn;
uniform vec2 u_levelsRgbOut;
uniform vec4 u_levelsRIn;
uniform vec2 u_levelsROut;
uniform vec4 u_levelsGIn;
uniform vec2 u_levelsGOut;
uniform vec4 u_levelsBIn;
uniform vec2 u_levelsBOut;

// Exposure: vec3(exposure, offset, gamma).
uniform vec3 u_exposure;

// Extended adjustments: normalized strength, or the two strength-weighted Split Tone tints.
uniform float u_amount;
uniform vec3 u_splitToneShadow;
uniform vec3 u_splitToneHighlight;

out vec4 outColor;

${blendFunctionsGlsl()}

// --- Curves -----------------------------------------------------------------------------------

float curveLookup(sampler2D lut, float value) {
  // Math.round half-up in the CPU reference is floor(v + 0.5) for these non-negative values.
  float rounded = floor(value + 0.5);
  int index = int(clamp(rounded, 0.0, 255.0));
  // LUT entries are exact bytes stored in an unorm8 texture; quantize the readback as well so
  // the second lookup sees the same integer input as the CPU reference.
  return floor(texelFetch(lut, ivec2(index, 0), 0).r * 255.0 + 0.5);
}

vec3 adjustCurves(vec3 colour) {
  return vec3(
    curveLookup(u_curveR, curveLookup(u_curveRgb, colour.r)),
    curveLookup(u_curveG, curveLookup(u_curveRgb, colour.g)),
    curveLookup(u_curveB, curveLookup(u_curveRgb, colour.b))
  );
}

// --- HSL --------------------------------------------------------------------------------------

float hueDistance(float a, float b) {
  // GLSL mod already returns a positive residue, unlike the signed JS remainder the CPU
  // reference normalises; this is the same circular signed distance in one step.
  float diff = mod(a - b + 180.0, 360.0) - 180.0;
  return abs(diff);
}

float hslRangeWeight(float hue, float center) {
  float d = hueDistance(hue, center);
  if (d <= 15.0) return 1.0;
  if (d >= 45.0) return 0.0;
  return (45.0 - d) / 30.0;
}

// RGB in 0..255 -> vec3(H degrees, S, L), the cylindrical model of the CPU reference.
vec3 rgbToHsl(vec3 colour) {
  vec3 rgb = colour / 255.0;
  float maxc = max(rgb.r, max(rgb.g, rgb.b));
  float minc = min(rgb.r, min(rgb.g, rgb.b));
  float delta = maxc - minc;
  float lightness = (maxc + minc) / 2.0;
  if (delta == 0.0) return vec3(0.0, 0.0, lightness);
  float saturation = delta / (1.0 - abs(2.0 * lightness - 1.0));
  float hue;
  if (maxc == rgb.r) {
    hue = 60.0 * mod((rgb.g - rgb.b) / delta, 6.0);
  } else if (maxc == rgb.g) {
    hue = 60.0 * ((rgb.b - rgb.r) / delta + 2.0);
  } else {
    hue = 60.0 * ((rgb.r - rgb.g) / delta + 4.0);
  }
  return vec3(mod(hue + 360.0, 360.0), saturation, lightness);
}

// vec3(H degrees, S, L) -> RGB in 0..255.
vec3 hslToRgb(float hue, float saturation, float lightness) {
  float chroma = (1.0 - abs(2.0 * lightness - 1.0)) * saturation;
  float sector = mod(hue + 360.0, 360.0) / 60.0;
  float x = chroma * (1.0 - abs(mod(sector, 2.0) - 1.0));
  float m = lightness - chroma / 2.0;
  vec3 rgb;
  if (sector < 1.0) rgb = vec3(chroma, x, 0.0);
  else if (sector < 2.0) rgb = vec3(x, chroma, 0.0);
  else if (sector < 3.0) rgb = vec3(0.0, chroma, x);
  else if (sector < 4.0) rgb = vec3(0.0, x, chroma);
  else if (sector < 5.0) rgb = vec3(x, 0.0, chroma);
  else rgb = vec3(chroma, 0.0, x);
  return (rgb + vec3(m)) * 255.0;
}

vec3 adjustHsl(vec3 colour) {
  vec3 hsl = rgbToHsl(colour);
  // Master and all range shifts are combined from the ORIGINAL hue, with the trapezoid weights.
  vec3 shifts = u_hslMaster;
  shifts += hslRangeWeight(hsl.x, 0.0) * u_hslReds;
  shifts += hslRangeWeight(hsl.x, 60.0) * u_hslYellows;
  shifts += hslRangeWeight(hsl.x, 120.0) * u_hslGreens;
  shifts += hslRangeWeight(hsl.x, 180.0) * u_hslCyans;
  shifts += hslRangeWeight(hsl.x, 240.0) * u_hslBlues;
  shifts += hslRangeWeight(hsl.x, 300.0) * u_hslMagentas;

  float hue = mod(hsl.x + shifts.x + 360.0, 360.0);
  float saturation = clamp(hsl.y * max(0.0, 1.0 + shifts.y / 100.0), 0.0, 1.0);
  float lightness = clamp(hsl.z * max(0.0, 1.0 + shifts.z / 100.0), 0.0, 1.0);
  return clamp(hslToRgb(hue, saturation, lightness), 0.0, 255.0);
}

// --- Levels -----------------------------------------------------------------------------------

float levelsChannel(float value, vec4 inParams, vec2 outParams) {
  float inBlack = inParams.x;
  float inWhite = inParams.y;
  float gamma = inParams.z;
  float span = inWhite - inBlack;
  float t = span > 0.0
    ? clamp((value - inBlack) / span, 0.0, 1.0)
    : (value <= inBlack ? 0.0 : 1.0);
  // Pin the endpoints before pow(): some GL implementations evaluate pow(0, small) through
  // log/exp and return a tiny non-zero value, which the extreme input ranges amplify badly.
  float corrected = t <= 0.0 ? 0.0 : t >= 1.0 ? 1.0 : pow(t, 1.0 / gamma);
  return outParams.x + corrected * (outParams.y - outParams.x);
}

float levelsMasterThenChannel(float value, vec4 channelIn, vec2 channelOut) {
  float master = levelsChannel(value, u_levelsRgbIn, u_levelsRgbOut);
  return levelsChannel(master, channelIn, channelOut);
}

vec3 adjustLevels(vec3 colour) {
  return clamp(vec3(
    levelsMasterThenChannel(colour.r, u_levelsRIn, u_levelsROut),
    levelsMasterThenChannel(colour.g, u_levelsGIn, u_levelsGOut),
    levelsMasterThenChannel(colour.b, u_levelsBIn, u_levelsBOut)
  ), 0.0, 255.0);
}

// --- Exposure ---------------------------------------------------------------------------------

float exposureChannel(float value) {
  float x = clamp((value / 255.0) * exp2(u_exposure.x) + u_exposure.y, 0.0, 1.0);
  // As in Levels, keep exact endpoints instead of relying on a driver-specific pow(0, y).
  float corrected = x <= 0.0 ? 0.0 : x >= 1.0 ? 1.0 : pow(x, 1.0 / u_exposure.z);
  return 255.0 * corrected;
}

vec3 adjustExposure(vec3 colour) {
  return clamp(vec3(exposureChannel(colour.r), exposureChannel(colour.g), exposureChannel(colour.b)), 0.0, 255.0);
}

// --- Extended adjustments (straight RGB in 0..1, matching core/adjustments/extended.ts) --------

const float RED_LUMA = 0.2126;
const float GREEN_LUMA = 0.7152;
const float BLUE_LUMA = 0.0722;

float luminance(vec3 rgb) {
  return rgb.g + RED_LUMA * (rgb.r - rgb.g) + BLUE_LUMA * (rgb.b - rgb.g);
}

vec3 shiftTonalRange(vec3 rgb, float amount, bool highlights) {
  float luma = luminance(rgb);
  float weight = highlights ? luma : 1.0 - luma;
  float target = amount >= 0.0 ? 1.0 : 0.0;
  return rgb + 0.3 * abs(amount) * weight * weight * (target - luma);
}

vec3 adjustLux(vec3 rgb, float amount) {
  float luma = luminance(rgb);
  float inv = 1.0 - luma;
  float lumaSquared = luma * luma;
  float midtones = 16.0 * lumaSquared * inv * inv;
  float shadowLift = 0.8 * luma * inv * inv * inv;
  float contrast = 0.25 * (luma - 0.5) * midtones;
  float highlightRollOff = 0.35 * lumaSquared * lumaSquared * inv;
  float mappedLuma = clamp(luma + amount * (shadowLift + contrast - highlightRollOff), 0.0, 1.0);

  float high = max(rgb.r, max(rgb.g, rgb.b));
  float low = min(rgb.r, min(rgb.g, rgb.b));
  float highOffset = high - luma;
  float lowOffset = luma - low;
  float scale = 1.0 + 0.25 * amount * midtones * (1.0 - (high - low));
  if (highOffset > 0.0) scale = min(scale, (1.0 - mappedLuma) / highOffset);
  if (lowOffset > 0.0) scale = min(scale, mappedLuma / lowOffset);
  return mappedLuma + (rgb - luma) * scale;
}

vec3 adjustSplitTone(vec3 rgb, vec3 shadowTint, vec3 highlightTint) {
  float luma = luminance(rgb);
  float inv = 1.0 - luma;
  return rgb + luma * inv * (inv * shadowTint + luma * highlightTint);
}

vec3 adjustExtended(
  vec3 rgb, ivec2 docPixel, ivec2 docSize, int adjustmentType, float amount,
  vec3 shadowTint, vec3 highlightTint
) {
  float positiveAmount = max(0.0, amount);
  switch (adjustmentType) {
    case ${ADJUSTMENT_TYPE_INDEX.contrast}:
      return (rgb - 0.5) * (1.0 + amount) + 0.5;
    case ${ADJUSTMENT_TYPE_INDEX.highlights}:
      return shiftTonalRange(rgb, amount, true);
    case ${ADJUSTMENT_TYPE_INDEX.shadows}:
      return shiftTonalRange(rgb, amount, false);
    case ${ADJUSTMENT_TYPE_INDEX.lux}:
      return adjustLux(rgb, positiveAmount);
    case ${ADJUSTMENT_TYPE_INDEX.warmth}:
      return rgb + 0.15 * amount * vec3(1.0, -(RED_LUMA - BLUE_LUMA) / GREEN_LUMA, -1.0);
    case ${ADJUSTMENT_TYPE_INDEX.tint}:
      return rgb + 0.15 * amount * vec3(1.0, -(RED_LUMA + BLUE_LUMA) / GREEN_LUMA, 1.0);
    case ${ADJUSTMENT_TYPE_INDEX.splitTone}:
      return adjustSplitTone(rgb, shadowTint, highlightTint);
    case ${ADJUSTMENT_TYPE_INDEX.fade}: {
      vec3 inv = 1.0 - rgb;
      return rgb + 0.25 * positiveAmount * inv * inv;
    }
    case ${ADJUSTMENT_TYPE_INDEX.vignette}: {
      // Document pixel centers in both the full-document and screen-space passes.
      vec2 centered = 2.0 * (vec2(docPixel) + 0.5) / vec2(docSize) - 1.0;
      float falloff = smoothstep(0.25, 1.0, dot(centered, centered));
      return rgb * (1.0 - positiveAmount * falloff);
    }
    default:
      return rgb;
  }
}

vec3 adjustStraight(vec3 rgb, ivec2 docPixel, ivec2 docSize) {
  switch (u_adjustmentType) {
    case ${ADJUSTMENT_TYPE_INDEX.hsl}: return adjustHsl(rgb * 255.0) / 255.0;
    case ${ADJUSTMENT_TYPE_INDEX.curves}: return adjustCurves(rgb * 255.0) / 255.0;
    case ${ADJUSTMENT_TYPE_INDEX.levels}: return adjustLevels(rgb * 255.0) / 255.0;
    case ${ADJUSTMENT_TYPE_INDEX.exposure}: return adjustExposure(rgb * 255.0) / 255.0;
    default:
      return adjustExtended(
        rgb, docPixel, docSize, u_adjustmentType, u_amount, u_splitToneShadow, u_splitToneHighlight
      );
  }
}

void main() {
  ivec2 docPixel = ivec2(gl_FragCoord.xy);
  vec4 backdrop = texelFetch(u_backdrop, docPixel, 0);
  float maskValue = u_hasMask ? texelFetch(u_mask, docPixel, 0).r : 1.0;
  float k = u_opacity * maskValue;
  float ab = backdrop.a;
  if (ab <= 0.0 || k <= 0.0) {
    outColor = backdrop;
    return;
  }

  // Un-premultiply, adjust in straight colour space, then reapply the backdrop alpha. The
  // adjusted colour is the source of B(cb, ca); alpha itself never changes.
  vec3 cb = clamp(backdrop.rgb / ab, 0.0, 1.0);
  vec3 ca = clamp(adjustStraight(cb, docPixel, textureSize(u_backdrop, 0)), 0.0, 1.0);
  vec3 blended = vec3(blendChannel(cb.r, ca.r), blendChannel(cb.g, ca.g), blendChannel(cb.b, ca.b));
  vec3 adjustedPremultiplied = ab * blended;
  outColor = vec4(mix(backdrop.rgb, adjustedPremultiplied, k), ab);
}
`;
