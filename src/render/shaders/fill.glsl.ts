// GLSL ES 3.00 source of the fill pass (Edit > Fill / Stroke; later Gradient and Paint Bucket).
// The maths mirrors the CPU reference in src/core/fill/fillReference.ts line by line.
//
// One fullscreen draw into a fresh texture the size of the target block:
//   src  = fillSource(pixel)                      straight colour + alpha of the fill source
//   as   = u_opacity · src.a · coverage
//   colour targets (premultiplied): co_p = cs·as·(1 − ab) + cb_p·(1 − as) + as·ab·B(cb, cs),
//                                   ao   = as + ab·(1 − as)
//   mask targets (r8 grey, opaque):  v'   = v + as·(B(v, grey) − v)
//
// Source kinds (`u_source`, FILL_SOURCE): only `solid` exists so far. Gradients add a kind and
// their own uniforms inside `fillSource` (pixel centre = `gl_FragCoord.xy` + block origin
// `u_origin` gives target coordinates); the compositing below stays shared.
//
// Blend functions: the exact GLSL of the compositor (`composite.glsl.ts`) is reused, cut out of
// its shader source between the first blend helper and `void main`, so both passes can never
// drift apart. Both use `uniform int u_mode` with BLEND_MODE_INDEX numbers.

import { COMPOSITE_FRAGMENT_SHADER } from './composite.glsl.ts';

export { BLEND_MODE_INDEX } from './composite.glsl.ts';

/** `u_source` values of FILL_FRAGMENT_SHADER. */
export const FILL_SOURCE = Object.freeze({
  solid: 0,
});

function blendFunctionsGlsl(): string {
  const start = COMPOSITE_FRAGMENT_SHADER.indexOf('float multiplyB');
  const end = COMPOSITE_FRAGMENT_SHADER.indexOf('void main');
  if (start < 0 || end < start) {
    throw new Error('composite.glsl.ts no longer exposes its blend functions to the fill pass');
  }
  return COMPOSITE_FRAGMENT_SHADER.slice(start, end);
}

export const FILL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_target;     // premultiplied colour, or r8 grey in .r (block-sized)
uniform sampler2D u_coverage;   // r8 coverage (block-sized), used when u_useCoverage
uniform bool u_useCoverage;
uniform bool u_isMask;
uniform int u_mode;             // BLEND_MODE_INDEX
uniform int u_source;           // FILL_SOURCE
uniform vec3 u_color;           // straight 0..1 (solid source)
uniform float u_grey;           // 0..1, the solid colour's luminance on masks
uniform float u_opacity;        // 0..1
uniform ivec2 u_origin;         // block origin in target pixels (for position-dependent sources)

out vec4 outColor;

${blendFunctionsGlsl()}
/** Straight colour and alpha of the fill source at a target pixel. */
vec4 fillSource(ivec2 targetPixel) {
  switch (u_source) {
    default: return vec4(u_color, 1.0); // solid
  }
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec4 dst = texelFetch(u_target, pixel, 0);
  vec4 src = fillSource(pixel + u_origin);
  float as = u_opacity * src.a;
  if (u_useCoverage) as *= texelFetch(u_coverage, pixel, 0).r;
  if (as <= 0.0) {
    outColor = dst;
    return;
  }
  if (u_isMask) {
    float v = dst.r;
    float grey = u_source == 0 ? u_grey : dot(src.rgb, vec3(0.299, 0.587, 0.114));
    outColor = vec4(clamp(v + as * (blendChannel(v, grey) - v), 0.0, 1.0), 0.0, 0.0, 1.0);
    return;
  }
  vec3 cs = src.rgb;
  float ab = dst.a;
  vec3 cb = ab > 0.0 ? clamp(dst.rgb / ab, 0.0, 1.0) : vec3(0.0);
  vec3 blended = vec3(blendChannel(cb.r, cs.r), blendChannel(cb.g, cs.g), blendChannel(cb.b, cs.b));
  vec3 colour = cs * as * (1.0 - ab) + dst.rgb * (1.0 - as) + as * ab * blended;
  outColor = vec4(colour, as + ab * (1.0 - as));
}
`;
