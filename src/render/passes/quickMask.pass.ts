// Quick Mask overlay (PRD §2.6): while Quick Mask is on, unselected areas are tinted red at 50 %
// (alpha = 1 − coverage), drawn after the composite and before the marching ants. Like every
// overlay it lives on the canvas only: readbacks and exports never contain it.
//
// The renderer hands the Quick Mask buffer (or the live stroke result while it is painted) to the
// pass as `ctx.quickMask`; the pass samples it per document pixel (nearest, like the composite).

import { createProgram, type Program } from '../gl/program';
import type { OverlayPass, OverlayPassContext } from '../renderer';
import { PRESENT_VERTEX_SHADER } from '../shaders/composite.glsl';

/** Overlay colour (straight sRGB 0..1) and opacity over fully unselected pixels. */
export const QUICK_MASK_COLOUR: readonly [number, number, number] = [1, 0, 0];
export const QUICK_MASK_OPACITY = 0.5;

const MASK_UNIT = 0;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_mask;
uniform ivec2 u_docPixels;
uniform vec3 u_colour;
uniform float u_opacity;
in vec2 v_doc;
out vec4 outColor;
void main() {
  ivec2 docPixel = clamp(ivec2(floor(v_doc)), ivec2(0), u_docPixels - 1);
  float selected = texelFetch(u_mask, docPixel, 0).r;
  float a = u_opacity * (1.0 - selected);
  // Premultiplied, blended with ONE / ONE_MINUS_SRC_ALPHA.
  outColor = vec4(u_colour * a, a);
}
`;

interface Resources {
  program: Program;
  vao: WebGLVertexArrayObject;
}

const resources = new WeakMap<WebGL2RenderingContext, Resources>();

function resourcesFor(gl: WebGL2RenderingContext): Resources {
  const existing = resources.get(gl);
  // Objects from before a context loss are dead after the restore.
  if (existing && gl.isProgram(existing.program.program)) return existing;
  const created: Resources = {
    program: createProgram(gl, PRESENT_VERTEX_SHADER, FRAGMENT_SHADER),
    vao: gl.createVertexArray(),
  };
  resources.set(gl, created);
  return created;
}

function draw(ctx: OverlayPassContext): void {
  const { gl, docToClip, document, quickMask } = ctx;
  if (!document || !quickMask || document.width === 0 || document.height === 0) return;
  const { program, vao } = resourcesFor(gl);
  program.use();
  gl.uniformMatrix3fv(program.uniform('u_docToClip'), false, docToClip);
  gl.uniform2f(program.uniform('u_docSize'), document.width, document.height);
  gl.uniform2i(program.uniform('u_docPixels'), document.width, document.height);
  gl.uniform3f(program.uniform('u_colour'), ...QUICK_MASK_COLOUR);
  gl.uniform1f(program.uniform('u_opacity'), QUICK_MASK_OPACITY);
  gl.uniform1i(program.uniform('u_mask'), MASK_UNIT);
  gl.activeTexture(gl.TEXTURE0 + MASK_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, quickMask);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.bindVertexArray(null);
  gl.disable(gl.BLEND);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.useProgram(null);
}

export const pass: OverlayPass = {
  id: 'quick-mask',
  // Above the composite, below the marching ants (100).
  order: 50,
  draw,
};
