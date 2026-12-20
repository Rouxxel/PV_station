// Crop preview: while the Crop tool is active the area of the document outside the crop
// rectangle is covered by a neutral dark veil, the rectangle is outlined with a 1-device-px
// dashed black/white line (AESTHETICS §4.2: crop guides are the one dashed border), rule-of-thirds
// lines show inside it while it is being dragged, and eight square handles (black/white, fixed
// screen size) sit on its corners and edge midpoints. Drawn after the composite in screen space,
// so readbacks and exports are unaffected.
//
// The tool drives it through `setCropPreview` (null hides it). A preview with `rect: null` frames
// the whole canvas of whichever document is shown; a preview with a rect is only drawn on the
// document it was made for (`docId`). Nothing animates: redraws happen on preview changes only.

import type { Rect } from '../../core/document/types';
import { createProgram, type Program } from '../gl/program';
import type { OverlayPass, OverlayPassContext } from '../renderer';

export interface CropPreview {
  /** The document the rectangle belongs to; null = any document. */
  docId: string | null;
  /** Document px; null = the whole canvas. */
  rect: Rect | null;
  /** Show the rule-of-thirds lines (while dragging). */
  thirds: boolean;
}

/** Veil over the cropped-away area: black at this alpha (neutral, R=G=B). */
export const CROP_VEIL_ALPHA = 0.55;
/** Handle side length in device pixels at a device-pixel ratio of 1. */
export const CROP_HANDLE_DEVICE_PX = 8;
const DASH_DEVICE_PX = 4;

/** Triangles `[x0, y0, …]` covering `rect` (document px). */
function quad(out: number[], x0: number, y0: number, x1: number, y1: number): void {
  if (x1 <= x0 || y1 <= y0) return;
  out.push(x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1);
}

export interface CropOverlayGeometry {
  /** Triangles over the document outside the rectangle. */
  veil: Float32Array;
  /** Line segments: the rectangle's outline. */
  outline: Float32Array;
  /** Line segments: the rule-of-thirds lines. */
  thirds: Float32Array;
  /** Triangles: handle bodies (outer square). */
  handlesOuter: Float32Array;
  /** Triangles: handle cores (inner square, 1 device px smaller on each side). */
  handlesInner: Float32Array;
}

/** The eight handle centres of `rect`: corners and edge midpoints, clockwise from top-left. */
export function cropHandlePoints(rect: Rect): { x: number; y: number }[] {
  const { x, y, width: w, height: h } = rect;
  return [
    { x, y },
    { x: x + w / 2, y },
    { x: x + w, y },
    { x: x + w, y: y + h / 2 },
    { x: x + w, y: y + h },
    { x: x + w / 2, y: y + h },
    { x, y: y + h },
    { x, y: y + h / 2 },
  ];
}

/**
 * Overlay geometry in document pixels for `rect` on a `docWidth` × `docHeight` document;
 * `pxPerDoc` is device pixels per document pixel (the zoom), used for the fixed-size handles.
 */
export function cropOverlayGeometry(
  rect: Rect,
  docWidth: number,
  docHeight: number,
  pxPerDoc: number,
  dpr = 1,
): CropOverlayGeometry {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.width;
  const y1 = rect.y + rect.height;
  const veil: number[] = [];
  quad(veil, 0, 0, docWidth, Math.min(docHeight, y0));
  quad(veil, 0, Math.max(0, y1), docWidth, docHeight);
  quad(veil, 0, Math.max(0, y0), Math.min(docWidth, x0), Math.min(docHeight, y1));
  quad(veil, Math.max(0, x1), Math.max(0, y0), docWidth, Math.min(docHeight, y1));
  const outline = [x0, y0, x1, y0, x1, y0, x1, y1, x1, y1, x0, y1, x0, y1, x0, y0];
  const thirds: number[] = [];
  for (const t of [1 / 3, 2 / 3]) {
    const x = x0 + rect.width * t;
    const y = y0 + rect.height * t;
    thirds.push(x, y0, x, y1, x0, y, x1, y);
  }
  const scale = Math.max(1, Math.round(dpr));
  const half = (CROP_HANDLE_DEVICE_PX * scale) / 2 / pxPerDoc;
  const inset = scale / pxPerDoc;
  const outer: number[] = [];
  const inner: number[] = [];
  for (const p of cropHandlePoints(rect)) {
    quad(outer, p.x - half, p.y - half, p.x + half, p.y + half);
    quad(inner, p.x - half + inset, p.y - half + inset, p.x + half - inset, p.y + half - inset);
  }
  return {
    veil: new Float32Array(veil),
    outline: new Float32Array(outline),
    thirds: new Float32Array(thirds),
    handlesOuter: new Float32Array(outer),
    handlesInner: new Float32Array(inner),
  };
}

// ------------------------------------------------------------------ module state

let preview: CropPreview | null = null;
let version = 0;
let drawnVersion = -1;
const listeners = new Set<() => void>();

/** Shows (or, with null, hides) the crop overlay. */
export function setCropPreview(next: CropPreview | null): void {
  if (next === null && preview === null) return;
  preview = next;
  version++;
  for (const listener of [...listeners]) listener();
}

export function getCropPreview(): CropPreview | null {
  return preview;
}

// ------------------------------------------------------------------ GL resources

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
uniform mat3 u_docToClip;
uniform vec2 u_halfPixel;
void main() {
  vec3 clip = u_docToClip * vec3(a_position, 1.0);
  gl_Position = vec4(clip.xy + u_halfPixel, 0.0, 1.0);
}
`;

// u_dash > 0: dashed black/white from the window position; else the solid u_color.
const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float u_dash;
uniform vec4 u_color;
out vec4 outColor;
void main() {
  if (u_dash > 0.0) {
    float k = floor((gl_FragCoord.x + gl_FragCoord.y) / u_dash);
    outColor = vec4(vec3(mod(k, 2.0)), 1.0);
  } else {
    outColor = u_color;
  }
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

function draw(ctx: OverlayPassContext): void {
  drawnVersion = version;
  const { gl, viewport, docToClip, document } = ctx;
  if (!preview || !document) return;
  if (preview.rect !== null && preview.docId !== null && preview.docId !== document.id) return;
  const rect = preview.rect ?? { x: 0, y: 0, width: document.width, height: document.height };
  const geometry = cropOverlayGeometry(
    rect,
    document.width,
    document.height,
    viewport.zoom,
    viewport.devicePixelRatio,
  );
  const res = resourcesFor(gl);
  const width = Math.round(viewport.canvasWidth);
  const height = Math.round(viewport.canvasHeight);
  const dash = DASH_DEVICE_PX * Math.max(1, Math.round(viewport.devicePixelRatio));
  res.program.use();
  gl.uniformMatrix3fv(res.program.uniform('u_docToClip'), false, docToClip);
  gl.bindVertexArray(res.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, res.buffer);

  const run = (
    data: Float32Array,
    mode: number,
    color: readonly number[] | null,
    half: boolean,
  ) => {
    if (data.length === 0) return;
    gl.uniform2f(res.program.uniform('u_halfPixel'), half ? 1 / width : 0, half ? -1 / height : 0);
    gl.uniform1f(res.program.uniform('u_dash'), color ? 0 : dash);
    const [r, g, b, a] = color ?? [0, 0, 0, 1];
    gl.uniform4f(res.program.uniform('u_color'), r!, g!, b!, a!);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    gl.drawArrays(mode, 0, data.length / 2);
  };

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  // Premultiplied black at CROP_VEIL_ALPHA.
  run(geometry.veil, gl.TRIANGLES, [0, 0, 0, CROP_VEIL_ALPHA], false);
  gl.disable(gl.BLEND);
  if (preview.thirds) run(geometry.thirds, gl.LINES, null, true);
  run(geometry.outline, gl.LINES, null, true);
  run(geometry.handlesOuter, gl.TRIANGLES, [0, 0, 0, 1], false);
  run(geometry.handlesInner, gl.TRIANGLES, [1, 1, 1, 1], false);

  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindVertexArray(null);
  gl.useProgram(null);
}

export const pass: OverlayPass = {
  id: 'crop',
  order: 150,
  draw,
  isDirty() {
    return drawnVersion !== version;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
