// GLSL ES 3.00 source of the resampling pass (Free Transform, Image Size, Rotate). The maths
// mirrors the CPU reference in src/core/geometry/resample.ts line by line:
//
//   p      = u_inverse · (gl_FragCoord.xy, 1)      destination pixel centre → source coordinates
//   nearest  texel floor(p + NEAREST_EPSILON)
//   bilinear 2×2 texels around p − 0.5, weights (1 − t, t)
//   bicubic  4×4 texels around p − 0.5, Catmull-Rom weights (a = −0.5), then clamped to a valid
//            premultiplied colour (alpha to [0, 1], colour to [0, alpha])
//
// Texels outside the source contribute nothing (clamp-to-transparent), so every filter is done
// by hand with texelFetch on the NEAREST-filtered premultiplied source texture: hardware LINEAR
// filtering would edge-extend (CLAMP_TO_EDGE), and its 8-bit fixed-point weights differ between
// drivers. Destination rows follow the pool convention (row 0 = first uploaded row), so
// gl_FragCoord.y is the destination row + 0.5 with no flip.
//
// Colour sources are premultiplied (rgba16f, or rgba8 on the float fallback); with `u_isMask` the
// source is an r8 mask read from `.r` and the result is written to `.r` of an r8 target.

import { BICUBIC_A, NEAREST_EPSILON } from '../../core/geometry/resample.ts';

/** `u_method` values of RESAMPLE_FRAGMENT_SHADER. */
export const RESAMPLE_METHOD_INDEX = Object.freeze({
  nearest: 0,
  bilinear: 1,
  bicubic: 2,
});

const float = (value: number): string =>
  Number.isInteger(value) ? value.toFixed(1) : String(value);

export const RESAMPLE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_source;   // premultiplied colour, or an r8 mask in .r (NEAREST filtered)
uniform ivec2 u_sourceSize;
uniform mat3 u_inverse;       // destination coordinates -> source coordinates (column-major)
uniform int u_method;         // RESAMPLE_METHOD_INDEX
uniform bool u_isMask;

out vec4 outColor;

const float NEAREST_EPSILON = ${float(NEAREST_EPSILON)};
const float A = ${float(BICUBIC_A)};

vec4 texel(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= u_sourceSize.x || p.y >= u_sourceSize.y) {
    return vec4(0.0); // outside the source: transparent
  }
  return texelFetch(u_source, p, 0);
}

vec4 cubicWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    A * t3 - 2.0 * A * t2 + A * t,
    (A + 2.0) * t3 - (A + 3.0) * t2 + 1.0,
    -(A + 2.0) * t3 + (2.0 * A + 3.0) * t2 - A * t,
    -A * t3 + A * t2
  );
}

vec4 sampleSource(vec2 p) {
  if (u_method == ${RESAMPLE_METHOD_INDEX.nearest}) {
    return texel(ivec2(floor(p + NEAREST_EPSILON)));
  }
  // Pixel centres sit at +0.5: shift so integer coordinates hit texel centres.
  vec2 f = p - 0.5;
  vec2 i = floor(f);
  vec2 t = f - i;
  ivec2 base = ivec2(i);
  if (u_method == ${RESAMPLE_METHOD_INDEX.bilinear}) {
    vec4 top = texel(base) * (1.0 - t.x) + texel(base + ivec2(1, 0)) * t.x;
    vec4 bottom = texel(base + ivec2(0, 1)) * (1.0 - t.x) + texel(base + ivec2(1, 1)) * t.x;
    return top * (1.0 - t.y) + bottom * t.y;
  }
  vec4 wx = cubicWeights(t.x);
  vec4 wy = cubicWeights(t.y);
  vec4 sum = vec4(0.0);
  for (int y = 0; y < 4; y++) {
    vec4 row = vec4(0.0);
    for (int x = 0; x < 4; x++) {
      row += texel(base + ivec2(x - 1, y - 1)) * wx[x];
    }
    sum += row * wy[y];
  }
  return sum;
}

void main() {
  vec2 p = (u_inverse * vec3(gl_FragCoord.xy, 1.0)).xy;
  vec4 s = sampleSource(p);
  if (u_isMask) {
    outColor = vec4(clamp(s.r, 0.0, 1.0), 0.0, 0.0, 1.0);
    return;
  }
  float a = clamp(s.a, 0.0, 1.0);
  outColor = vec4(clamp(s.rgb, vec3(0.0), vec3(a)), a);
}
`;
