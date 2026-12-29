// GLSL ES 3.00 sources for the brush engine (src/render/brushEngine.ts). The maths mirrors the
// CPU references in src/core/brush/dabs.ts line by line.
//
// Pass 1 (dabs -> stroke mask): one instanced quad per dab writes `flowAlpha · coverage` into
// the red channel of a float stroke-mask texture with blendFunc(ONE, ONE_MINUS_SRC_COLOR):
//   mask' = src + mask · (1 − src) = 1 − (1 − mask)(1 − src)
// which is the flow formula `1 − Π(1 − flowAlpha · coverage)`, independent of dab order.
//
// Pass 2 (target + mask -> result): a fullscreen pass, scissored to the dirty rect, applies
// `opacity · mask` to the untouched stroke target (premultiplied colour or r8 grey). With a
// selection clip (`u_useClip`) the effect is further multiplied by the r8 clip texture.

/** Per-instance attribute `a_dab = (x, y, diameter, flowAlpha)` in document px. */
export const DAB_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec4 a_dab;
uniform vec2 u_targetSize;
out vec2 v_center;
out float v_radius;
out float v_flow;

void main() {
  // Two triangles from gl_VertexID 0..5, covering the dab plus one pixel of margin.
  int corner = gl_VertexID % 6;
  vec2 unit = vec2(
    (corner == 1 || corner == 2 || corner == 4) ? 1.0 : -1.0,
    (corner == 2 || corner == 4 || corner == 5) ? 1.0 : -1.0);
  float radius = max(a_dab.z * 0.5, 1.0); // dabRadius(): MIN_DAB_RADIUS = 1
  vec2 position = a_dab.xy + unit * (radius + 1.0);
  v_center = a_dab.xy;
  v_radius = radius;
  v_flow = a_dab.w;
  // Framebuffer row 0 is document row 0 (textures are top-down), so y is not flipped.
  gl_Position = vec4(position / u_targetSize * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const DAB_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_center;
in float v_radius;
in float v_flow;
uniform vec2 u_tip; // hardness, square flag
out vec4 outColor;

void main() {
  // gl_FragCoord.xy is the pixel centre (x + 0.5, y + 0.5).
  vec2 delta = gl_FragCoord.xy - v_center;
  float dist = u_tip.y == 1.0 ? max(abs(delta.x), abs(delta.y)) : length(delta);
  float inner = max(0.0, min(u_tip.x * v_radius, v_radius - 1.0));
  float t = clamp((dist - inner) / (v_radius - inner), 0.0, 1.0);
  float coverage = 1.0 - t * t * (3.0 - 2.0 * t);
  float a = v_flow * coverage;
  outColor = vec4(a, 0.0, 0.0, a);
}
`;

/** `u_mode` values of APPLY_FRAGMENT_SHADER. */
export const APPLY_MODE = Object.freeze({
  paintColor: 0,
  eraseColor: 1,
  paintMask: 2,
  eraseMask: 3,
});

export const APPLY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_target;   // premultiplied colour, or r8 grey in .r
uniform sampler2D u_mask;     // stroke mask in .r
uniform float u_opacity;
uniform int u_mode;           // APPLY_MODE
uniform vec3 u_color;         // straight 0..1
uniform float u_grey;         // 0..1
uniform sampler2D u_clip;     // selection coverage in .r (r8, target pixels)
uniform bool u_useClip;
out vec4 outColor;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec4 dst = texelFetch(u_target, pixel, 0);
  float as = u_opacity * clamp(texelFetch(u_mask, pixel, 0).r, 0.0, 1.0);
  if (u_useClip) as *= texelFetch(u_clip, pixel, 0).r;
  switch (u_mode) {
    case 0: outColor = vec4(u_color * as, as) + dst * (1.0 - as); break;
    case 1: outColor = dst * (1.0 - as); break;
    case 2: outColor = vec4(dst.r + (u_grey - dst.r) * as, 0.0, 0.0, 1.0); break;
    default: outColor = vec4(dst.r * (1.0 - as), 0.0, 0.0, 1.0); break;
  }
}
`;
