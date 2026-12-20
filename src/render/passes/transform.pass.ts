// Free Transform overlay: the transformed bounding box as a 1-device-px dashed black/white line
// (AESTHETICS: the only dashed lines are the crop/transform guides) and its 8 handles as small
// white squares with a black rim, all screen-aligned and drawn after the composite (never part
// of it, so readbacks and exports are unaffected).
//
// The view hands the box over with `setTransformOverlay` (null hides it); `isDirty` and
// `subscribe` ask for a frame when it changes. The dashes are static (no animation).

import type { Point } from '../../core/geometry/viewport';
import { createProgram, type Program } from '../gl/program';
import type { OverlayPass, OverlayPassContext } from '../renderer';

/** What the pass draws, in document px. */
export interface TransformOverlay {
  /** Box corners in drawing order (nw, ne, se, sw). */
  readonly quad: readonly Point[];
  /** Handle centres. */
  readonly handles: readonly Point[];
}

/** Handle square: white core and black rim sizes in device px at a pixel ratio of 1. */
export const HANDLE_CORE_PX = 7;
export const HANDLE_RIM_PX = 1;
/** Dash length in device px at a pixel ratio of 1. */
const DASH_DEVICE_PX = 4;

let overlay: TransformOverlay | null = null;
let version = 0;
let drawnVersion = -1;
const listeners = new Set<() => void>();

/** Shows (or, with null, hides) the transform box. */
export function setTransformOverlay(next: TransformOverlay | null): void {
  if (next === overlay) return;
  overlay = next;
  version++;
  for (const listener of [...listeners]) listener();
}

export function getTransformOverlay(): TransformOverlay | null {
  return overlay;
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
uniform mat3 u_docToClip;
uniform vec2 u_halfPixel;
uniform int u_screen;
void main() {
  vec2 clip = u_screen == 1 ? a_position : (u_docToClip * vec3(a_position, 1.0)).xy + u_halfPixel;
  gl_Position = vec4(clip, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float u_dash;
uniform int u_mode;   // 0 = dashed line, 1 = solid colour
uniform vec3 u_color;
out vec4 outColor;
void main() {
  if (u_mode == 1) {
    outColor = vec4(u_color, 1.0);
    return;
  }
  float k = floor((gl_FragCoord.x + gl_FragCoord.y) / u_dash);
  outColor = vec4(vec3(mod(k, 2.0)), 1.0);
}
`;

interface Resources {
  program: Program;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
}

const resources = new WeakMap<WebGL2RenderingContext, Resources>();

function resourcesFor(gl: WebGL2RenderingContext): Resources {
  const existing = resources.get(gl);
  if (existing && gl.isProgram(existing.program.program)) return existing;
  const program = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
  const buffer = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const location = program.attribute('a_position');
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  const created = { program, vao, buffer };
  resources.set(gl, created);
  return created;
}

/** Two triangles covering the device-px square of `size` centred on clip point (cx, cy). */
function square(out: number[], cx: number, cy: number, size: number, w: number, h: number) {
  const hx = size / w;
  const hy = size / h;
  out.push(cx - hx, cy - hy, cx + hx, cy - hy, cx + hx, cy + hy);
  out.push(cx - hx, cy - hy, cx + hx, cy + hy, cx - hx, cy + hy);
}

function draw(ctx: OverlayPassContext): void {
  drawnVersion = version;
  const box = overlay;
  if (!box || !ctx.document || box.quad.length < 2) return;
  const { gl, viewport, docToClip } = ctx;
  const width = Math.round(viewport.canvasWidth);
  const height = Math.round(viewport.canvasHeight);
  const ratio = Math.max(1, Math.round(viewport.devicePixelRatio));
  const res = resourcesFor(gl);
  const { program } = res;
  program.use();
  gl.bindVertexArray(res.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, res.buffer);
  gl.uniformMatrix3fv(program.uniform('u_docToClip'), false, docToClip);
  gl.uniform2f(program.uniform('u_halfPixel'), 1 / width, -1 / height);
  gl.uniform1f(program.uniform('u_dash'), DASH_DEVICE_PX * ratio);

  // Box outline, closed.
  const lines: number[] = [];
  for (let i = 0; i < box.quad.length; i++) {
    const a = box.quad[i]!;
    const b = box.quad[(i + 1) % box.quad.length]!;
    lines.push(a.x, a.y, b.x, b.y);
  }
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lines), gl.DYNAMIC_DRAW);
  gl.uniform1i(program.uniform('u_screen'), 0);
  gl.uniform1i(program.uniform('u_mode'), 0);
  gl.drawArrays(gl.LINES, 0, lines.length / 2);

  // Handles: a black square, then the white core on top, snapped to whole device pixels.
  const core = HANDLE_CORE_PX * ratio;
  const rim = core + 2 * HANDLE_RIM_PX * ratio;
  const outer: number[] = [];
  const inner: number[] = [];
  for (const p of box.handles) {
    const x = docToClip[0] * p.x + docToClip[3] * p.y + docToClip[6];
    const y = docToClip[1] * p.x + docToClip[4] * p.y + docToClip[7];
    // Snap the centre to a device pixel centre (odd sizes stay crisp).
    const px = Math.floor(((x + 1) / 2) * width) + 0.5;
    const py = Math.floor(((y + 1) / 2) * height) + 0.5;
    const cx = (px / width) * 2 - 1;
    const cy = (py / height) * 2 - 1;
    square(outer, cx, cy, rim, width, height);
    square(inner, cx, cy, core, width, height);
  }
  gl.uniform1i(program.uniform('u_screen'), 1);
  gl.uniform1i(program.uniform('u_mode'), 1);
  gl.uniform3f(program.uniform('u_color'), 0, 0, 0);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(outer), gl.DYNAMIC_DRAW);
  gl.drawArrays(gl.TRIANGLES, 0, outer.length / 2);
  gl.uniform3f(program.uniform('u_color'), 1, 1, 1);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(inner), gl.DYNAMIC_DRAW);
  gl.drawArrays(gl.TRIANGLES, 0, inner.length / 2);

  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindVertexArray(null);
  gl.useProgram(null);
}

export const pass: OverlayPass = {
  id: 'transform',
  order: 150,
  draw,
  isDirty: () => drawnVersion !== version,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
