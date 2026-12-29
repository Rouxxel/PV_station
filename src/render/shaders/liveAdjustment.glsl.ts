// GLSL ES 3.00 source for the live adjustment fast path.
//
// During a control drag the canvas is the only consumer of the edited composite. The normal
// pipeline still composites at document resolution so readbacks and the committed frame are
// exact, but that means several 4K intermediate passes per pointer frame. This shader instead
// evaluates the same pixel-local adjustment and supported suffix at the document
// texel that the nearest-neighbour present pass would sample for each screen fragment. Because
// every operation is pixel-local and the vertex stage/v_doc evaluation are the present pass's
// own, the canvas result is the same while memory traffic scales with screen pixels rather
// than document pixels. The shader reproduces each pass's intermediate quantization before
// evaluating the following layer, preserving the render target's rounding boundaries.

import { ADJUSTMENT_FRAGMENT_SHADER } from './adjustments.glsl.ts';
import { COMPOSITE_FRAGMENT_SHADER } from './composite.glsl.ts';

/** A nine-effect stack can preview its first adjustment and up to eight extended successors. */
export const MAX_LIVE_EXTENDED_SUFFIX = 8;

/** Blend helpers shared by the compositor, with the mode passed instead of a pass-global uniform. */
function blendDefinitionsGlsl(): string {
  const start = COMPOSITE_FRAGMENT_SHADER.indexOf('float multiplyB');
  const end = COMPOSITE_FRAGMENT_SHADER.indexOf('void main');
  if (start < 0 || end < start) {
    throw new Error('composite.glsl.ts no longer exposes its blend functions to live preview');
  }
  const source = COMPOSITE_FRAGMENT_SHADER.slice(start, end);
  const renamed = source
    .replace(
      'float blendChannel(float cb, float cs) {',
      'float blendChannelForMode(int mode, float cb, float cs) {',
    )
    .replace('switch (u_mode)', 'switch (mode)');
  if (renamed === source) {
    throw new Error('composite.glsl.ts blendChannel shape changed; live preview cannot reuse it');
  }
  return renamed;
}

/** Adjustment uniforms and colour transforms, without the document-space pass main(). */
function adjustmentDefinitionsGlsl(): string {
  const uniformsStart = ADJUSTMENT_FRAGMENT_SHADER.indexOf('// Curves:');
  const uniformsEnd = ADJUSTMENT_FRAGMENT_SHADER.indexOf('out vec4 outColor;', uniformsStart);
  const functionsStart = ADJUSTMENT_FRAGMENT_SHADER.indexOf('// --- Curves', uniformsEnd);
  const functionsEnd = ADJUSTMENT_FRAGMENT_SHADER.indexOf('void main()', functionsStart);
  if (
    uniformsStart < 0 ||
    uniformsEnd < uniformsStart ||
    functionsStart < 0 ||
    functionsEnd < functionsStart
  ) {
    throw new Error('adjustments.glsl.ts no longer exposes its transforms to live preview');
  }
  return (
    ADJUSTMENT_FRAGMENT_SHADER.slice(uniformsStart, uniformsEnd) +
    ADJUSTMENT_FRAGMENT_SHADER.slice(functionsStart, functionsEnd)
  );
}

/**
 * Present-shader fragment companion: evaluates the cached composite below one adjustment, the
 * adjustment itself, and a supported suffix for the exact document texel selected by `v_doc`.
 * It then applies the same checkerboard composite as the normal present
 * pass. Texture inputs remain document-sized; only rasterization is screen-sized.
 */
export const LIVE_ADJUSTMENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_below;          // premultiplied composite below the adjustment, document-sized
uniform bool u_hasBelow;
uniform sampler2D u_adjustmentMask; // r8, document-sized (1x1 white when absent)
uniform bool u_hasAdjustmentMask;
uniform float u_adjustmentOpacity;
uniform int u_adjustmentMode;       // BLEND_MODE_INDEX
uniform int u_adjustmentType;       // ADJUSTMENT_TYPE_INDEX

// Optional normal, unmasked extended layers above the edited adjustment.
uniform int u_extendedCount;
uniform vec3 u_extendedParams[${MAX_LIVE_EXTENDED_SUFFIX}]; // type, opacity, amount
uniform vec3 u_extendedShadow[${MAX_LIVE_EXTENDED_SUFFIX}];
uniform vec3 u_extendedHighlight[${MAX_LIVE_EXTENDED_SUFFIX}];

uniform sampler2D u_pixel;          // premultiplied following pixel layer, layer-sized
uniform sampler2D u_pixelMask;      // r8, document-sized (1x1 white when absent)
uniform bool u_hasPixel;
uniform bool u_hasPixelMask;
uniform float u_pixelOpacity;
uniform ivec2 u_pixelOffset;
uniform ivec2 u_pixelSize;
uniform int u_pixelMode;            // BLEND_MODE_INDEX

uniform ivec2 u_docPixels;
uniform bool u_halfIntermediate;    // true for RGBA16F targets, false for the RGBA8 fallback
uniform float u_canvasHeight;
uniform float u_checkerSize;
uniform vec3 u_checkerLight;
uniform vec3 u_checkerDark;

in vec2 v_doc;
out vec4 outColor;

${blendDefinitionsGlsl()}

${adjustmentDefinitionsGlsl()}

// The fused passes would normally write and re-read an intermediate texture. Reproduce that
// texture's quantization so the following layer sees the same input as in the unfused pipeline.
vec4 quantizeIntermediate(vec4 value) {
  if (!u_halfIntermediate) return floor(value * 255.0 + 0.5) / 255.0;
  vec2 rg = unpackHalf2x16(packHalf2x16(value.rg));
  vec2 ba = unpackHalf2x16(packHalf2x16(value.ba));
  return vec4(rg, ba);
}

vec4 applyAdjustment(vec4 backdrop, ivec2 docPixel) {
  float maskValue = u_hasAdjustmentMask ? texelFetch(u_adjustmentMask, docPixel, 0).r : 1.0;
  float k = u_adjustmentOpacity * maskValue;
  float ab = backdrop.a;
  if (ab <= 0.0 || k <= 0.0) return backdrop;

  vec3 cb = clamp(backdrop.rgb / ab, 0.0, 1.0);
  vec3 ca = clamp(adjustStraight(cb, docPixel, u_docPixels), 0.0, 1.0);
  vec3 blended = vec3(
    blendChannelForMode(u_adjustmentMode, cb.r, ca.r),
    blendChannelForMode(u_adjustmentMode, cb.g, ca.g),
    blendChannelForMode(u_adjustmentMode, cb.b, ca.b)
  );
  return vec4(mix(backdrop.rgb, ab * blended, k), ab);
}

vec4 applyExtendedSuffix(vec4 backdrop, ivec2 docPixel) {
  float alpha = backdrop.a;
  if (alpha <= 0.0) return backdrop;
  for (int i = 0; i < u_extendedCount; i++) {
    vec3 params = u_extendedParams[i];
    vec3 cb = clamp(backdrop.rgb / alpha, 0.0, 1.0);
    vec3 ca = adjustExtended(
      cb, docPixel, u_docPixels, int(params.x), params.z, u_extendedShadow[i], u_extendedHighlight[i]
    );
    vec3 adjusted = alpha * clamp(ca, 0.0, 1.0);
    backdrop = quantizeIntermediate(vec4(mix(backdrop.rgb, adjusted, params.y), alpha));
  }
  return backdrop;
}

vec4 applyPixelLayer(vec4 backdrop, ivec2 docPixel) {
  ivec2 layerPixel = docPixel - u_pixelOffset;
  if (any(lessThan(layerPixel, ivec2(0))) || any(greaterThanEqual(layerPixel, u_pixelSize))) {
    return backdrop;
  }
  vec4 source = texelFetch(u_pixel, layerPixel, 0);
  float maskValue = u_hasPixelMask ? texelFetch(u_pixelMask, docPixel, 0).r : 1.0;
  float as = source.a * u_pixelOpacity * maskValue;
  if (as <= 0.0) return backdrop;

  vec3 cs = source.a > 0.0 ? clamp(source.rgb / source.a, 0.0, 1.0) : vec3(0.0);
  float ab = backdrop.a;
  vec3 cb = ab > 0.0 ? clamp(backdrop.rgb / ab, 0.0, 1.0) : vec3(0.0);
  vec3 blended = vec3(
    blendChannelForMode(u_pixelMode, cb.r, cs.r),
    blendChannelForMode(u_pixelMode, cb.g, cs.g),
    blendChannelForMode(u_pixelMode, cb.b, cs.b)
  );
  vec3 colour = cs * as * (1.0 - ab) + backdrop.rgb * (1.0 - as) + as * ab * blended;
  return vec4(colour, as + ab * (1.0 - as));
}

void main() {
  ivec2 docPixel = clamp(ivec2(floor(v_doc)), ivec2(0), u_docPixels - 1);
  vec4 backdrop = u_hasBelow ? texelFetch(u_below, docPixel, 0) : vec4(0.0);
  vec4 colour = quantizeIntermediate(applyAdjustment(backdrop, docPixel));
  if (u_extendedCount > 0) colour = applyExtendedSuffix(colour, docPixel);
  if (u_hasPixel) colour = quantizeIntermediate(applyPixelLayer(colour, docPixel));

  vec2 fromTopLeft = vec2(gl_FragCoord.x, u_canvasHeight - gl_FragCoord.y);
  ivec2 cell = ivec2(floor(fromTopLeft / u_checkerSize));
  vec3 checker = ((cell.x + cell.y) & 1) == 0 ? u_checkerLight : u_checkerDark;
  outColor = vec4(colour.rgb + checker * (1.0 - colour.a), 1.0);
}
`;
