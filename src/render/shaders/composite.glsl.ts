// GLSL ES 3.00 sources for the flat-stack compositor and the on-screen presentation pass.
//
// Layer-onto-backdrop (architecture §3, "Compositing maths"), evaluated per document pixel:
//   as   = pixelAlpha · opacity · maskValue
//   co_p = cs·as·(1 − ab) + cb_p·(1 − as) + as·ab·B(cb, cs)
//   ao   = as + ab·(1 − as)
// with premultiplied textures on both sides and B one of the 12 separable W3C blend functions,
// mirroring src/core/blend/blendModes.ts line by line.
//
// Blend-mode strategy: ONE program with a `uniform int u_mode` switch instead of 12 program
// variants. The mode is constant for a whole draw, so every fragment takes the same branch (no
// divergence cost on any GPU), while 12 variants would mean 12 compile/link steps at startup
// (slow on integrated graphics with ANGLE/D3D) and 12 sets of uniform locations to manage.

import type { BlendMode } from '../../core/document/types.ts';

/** Integer passed as `u_mode` for each blend mode; the GLSL switch below uses the same numbers. */
export const BLEND_MODE_INDEX: Readonly<Record<BlendMode, number>> = Object.freeze({
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  'soft-light': 4,
  'hard-light': 5,
  darken: 6,
  lighten: 7,
  'color-dodge': 8,
  'color-burn': 9,
  difference: 10,
  exclusion: 11,
});

/**
 * Fragment shader for one layer composited onto the backdrop, drawn with the fullscreen
 * triangle into a document-sized target. Framebuffer row 0 is document row 0 (textures are
 * top-down), so `gl_FragCoord.xy` floored is the document pixel.
 */
export const COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_backdrop;   // premultiplied, document-sized
uniform sampler2D u_layer;      // premultiplied, layer-sized
uniform sampler2D u_mask;       // r8, document-sized (1x1 white when u_hasMask is false)
uniform bool u_hasMask;
uniform float u_opacity;
uniform ivec2 u_layerOffset;    // layer placement in document space
uniform ivec2 u_layerSize;
uniform int u_mode;             // BLEND_MODE_INDEX

out vec4 outColor;

float multiplyB(float cb, float cs) { return cb * cs; }
float screenB(float cb, float cs) { return cb + cs - cb * cs; }
float hardLightB(float cb, float cs) {
  return cs <= 0.5 ? multiplyB(cb, 2.0 * cs) : screenB(cb, 2.0 * cs - 1.0);
}
float softLightB(float cb, float cs) {
  if (cs <= 0.5) {
    return cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb);
  }
  float d = cb <= 0.25 ? ((16.0 * cb - 12.0) * cb + 4.0) * cb : sqrt(cb);
  return cb + (2.0 * cs - 1.0) * (d - cb);
}
float colorDodgeB(float cb, float cs) {
  if (cb == 0.0) return 0.0;
  if (cs == 1.0) return 1.0;
  return min(1.0, cb / (1.0 - cs));
}
float colorBurnB(float cb, float cs) {
  if (cb == 1.0) return 1.0;
  if (cs == 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - cb) / cs);
}

float blendChannel(float cb, float cs) {
  switch (u_mode) {
    case 1: return multiplyB(cb, cs);
    case 2: return screenB(cb, cs);
    case 3: return hardLightB(cs, cb); // overlay = hard light with the operands swapped
    case 4: return softLightB(cb, cs);
    case 5: return hardLightB(cb, cs);
    case 6: return min(cb, cs);
    case 7: return max(cb, cs);
    case 8: return colorDodgeB(cb, cs);
    case 9: return colorBurnB(cb, cs);
    case 10: return abs(cb - cs);
    case 11: return cb + cs - 2.0 * cb * cs;
    default: return cs; // normal
  }
}

void main() {
  ivec2 docPixel = ivec2(gl_FragCoord.xy);
  vec4 backdrop = texelFetch(u_backdrop, docPixel, 0);
  ivec2 layerPixel = docPixel - u_layerOffset;
  // Outside the layer bounds the layer is transparent: the backdrop passes through unchanged.
  if (any(lessThan(layerPixel, ivec2(0))) || any(greaterThanEqual(layerPixel, u_layerSize))) {
    outColor = backdrop;
    return;
  }
  vec4 source = texelFetch(u_layer, layerPixel, 0);
  float maskValue = u_hasMask ? texelFetch(u_mask, docPixel, 0).r : 1.0;
  float as = source.a * u_opacity * maskValue;
  if (as <= 0.0) {
    outColor = backdrop;
    return;
  }
  // Un-premultiply (c = a > 0 ? c_p / a : 0); clamp the half-float rounding back into [0, 1]
  // so the blend functions see the same domain as the CPU reference.
  vec3 cs = source.a > 0.0 ? clamp(source.rgb / source.a, 0.0, 1.0) : vec3(0.0);
  float ab = backdrop.a;
  vec3 cb = ab > 0.0 ? clamp(backdrop.rgb / ab, 0.0, 1.0) : vec3(0.0);
  vec3 blended = vec3(blendChannel(cb.r, cs.r), blendChannel(cb.g, cs.g), blendChannel(cb.b, cs.b));
  vec3 colour = cs * as * (1.0 - ab) + backdrop.rgb * (1.0 - as) + as * ab * blended;
  outColor = vec4(colour, as + ab * (1.0 - as));
}
`;

/**
 * Vertex shader for the document quad on screen: a 4-vertex triangle strip driven by
 * gl_VertexID, spanning document space [0, width] × [0, height] and mapped to clip space by
 * the viewport's `docToClipMatrix` (which already flips y).
 */
export const PRESENT_VERTEX_SHADER = `#version 300 es
uniform mat3 u_docToClip;
uniform vec2 u_docSize;
out vec2 v_doc;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  v_doc = corner * u_docSize;
  vec3 clip = u_docToClip * vec3(v_doc, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}
`;

/**
 * Presents the premultiplied document composite over a transparency checkerboard. The
 * checkerboard is laid out in screen space (cells of `u_checkerSize` device pixels from the
 * canvas top-left corner), so it stays put while the document pans and zooms.
 */
export const PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_composite;
uniform ivec2 u_docPixels;      // document size (u_docSize in the vertex stage is a vec2)
uniform float u_canvasHeight;
uniform float u_checkerSize;
uniform vec3 u_checkerLight;
uniform vec3 u_checkerDark;
in vec2 v_doc;
out vec4 outColor;

void main() {
  ivec2 docPixel = clamp(ivec2(floor(v_doc)), ivec2(0), u_docPixels - 1);
  vec4 colour = texelFetch(u_composite, docPixel, 0);
  vec2 fromTopLeft = vec2(gl_FragCoord.x, u_canvasHeight - gl_FragCoord.y);
  ivec2 cell = ivec2(floor(fromTopLeft / u_checkerSize));
  vec3 checker = ((cell.x + cell.y) & 1) == 0 ? u_checkerLight : u_checkerDark;
  outColor = vec4(colour.rgb + checker * (1.0 - colour.a), 1.0);
}
`;
