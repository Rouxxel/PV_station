// Marching ants: the selection outline as black/white dashes, drawn after the composite in
// screen space (AESTHETICS §2: selection = marching ants only, black/white; never part of the
// composite, so readbacks and exports are unaffected).
//
// - Outline: the pixel edges between selected (coverage >= 128, the 50 % iso-level) and
//   unselected pixels, merged into straight runs. It is computed once per selection object (the
//   document replaces selections, never mutates them) and uploaded once per GL context.
// - Drawing: 1-device-px GL lines in document space through `docToClip`, shifted half a device
//   pixel so they land on whole device pixels. The dash colour comes from the window position
//   (diagonal 4-device-px dashes), so it stays crisp at any zoom; the dash phase steps every
//   200 ms (no easing). Under `prefers-reduced-motion: reduce` the dashes stay still.
// - Marquee / lasso preview: `setSelectionPreview` shows the outline of the shape being drawn (a
//   rectangle, an ellipse or a lasso path in document px); with `replaces` the current
//   selection's ants are hidden meanwhile (a New-mode drag replaces the selection).
// - Redraws: `isDirty` reports a new preview or a new dash step; `subscribe` listeners are told
//   when either happens so the view schedules a frame.

import type { Rect, Selection } from '../../core/document/types';
import { createProgram, type Program } from '../gl/program';
import type { OverlayPass, OverlayPassContext } from '../renderer';

/** Coverage at or above this byte counts as inside for the outline. */
export const OUTLINE_THRESHOLD = 128;
/** Time between dash steps (ms). */
export const ANTS_STEP_MS = 200;
/** Steps per full dash cycle (one black + one white dash). */
const STEPS_PER_CYCLE = 8;
/** Dash length in device pixels at a device-pixel ratio of 1. */
const DASH_DEVICE_PX = 4;

export interface ShapeSelectionPreview {
  shape: 'rect' | 'ellipse';
  /** Document pixels; the ellipse is inscribed in this rectangle. */
  rect: Rect;
  /** Hide the current selection's ants while the preview shows. */
  replaces: boolean;
}

/** A lasso path being drawn: a polyline through `points` (document px). */
export interface PathSelectionPreview {
  shape: 'path';
  points: readonly { x: number; y: number }[];
  /** Also draw the segment from the last point back to the first. */
  closed: boolean;
  /** Hide the current selection's ants while the preview shows. */
  replaces: boolean;
}

export type SelectionPreview = ShapeSelectionPreview | PathSelectionPreview;

/**
 * The selection outline as line segments `[x0, y0, x1, y1, …]` in document pixels: the edges
 * between pixels inside (coverage ≥ 128) and outside, horizontal and vertical runs merged.
 */
export function selectionOutline(selection: Selection): Float32Array {
  const { width, height, alpha, bounds } = selection;
  const out: number[] = [];
  if (bounds.width <= 0 || bounds.height <= 0) return new Float32Array(0);
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && alpha[y * width + x]! >= OUTLINE_THRESHOLD;
  const x0 = bounds.x;
  const x1 = bounds.x + bounds.width;
  const y0 = bounds.y;
  const y1 = bounds.y + bounds.height;
  // Horizontal edges at y = ey, between rows ey - 1 and ey.
  for (let ey = y0; ey <= y1; ey++) {
    let start = -1;
    for (let x = x0; x <= x1; x++) {
      const edge = x < x1 && inside(x, ey - 1) !== inside(x, ey);
      if (edge && start < 0) start = x;
      else if (!edge && start >= 0) {
        out.push(start, ey, x, ey);
        start = -1;
      }
    }
  }
  // Vertical edges at x = ex, between columns ex - 1 and ex.
  for (let ex = x0; ex <= x1; ex++) {
    let start = -1;
    for (let y = y0; y <= y1; y++) {
      const edge = y < y1 && inside(ex - 1, y) !== inside(ex, y);
      if (edge && start < 0) start = y;
      else if (!edge && start >= 0) {
        out.push(ex, start, ex, y);
        start = -1;
      }
    }
  }
  return new Float32Array(out);
}

/** Segments of the preview outline in document pixels; `zoom` picks the ellipse resolution. */
export function previewOutline(preview: SelectionPreview, zoom: number): Float32Array {
  if (preview.shape === 'path') {
    const { points, closed } = preview;
    const segments = points.length < 2 ? 0 : closed ? points.length : points.length - 1;
    const out = new Float32Array(segments * 4);
    for (let i = 0; i < segments; i++) {
      const a = points[i]!;
      const b = points[(i + 1) % points.length]!;
      out.set([a.x, a.y, b.x, b.y], i * 4);
    }
    return out;
  }
  const { x, y, width, height } = preview.rect;
  if (preview.shape === 'rect') {
    const x1 = x + width;
    const y1 = y + height;
    return new Float32Array([x, y, x1, y, x1, y, x1, y1, x1, y1, x, y1, x, y1, x, y]);
  }
  const rx = Math.abs(width) / 2;
  const ry = Math.abs(height) / 2;
  const cx = x + width / 2;
  const cy = y + height / 2;
  // About one segment per 4 device px of circumference.
  const circumference = 2 * Math.PI * Math.sqrt((rx * rx + ry * ry) / 2) * zoom;
  const n = Math.max(16, Math.min(1024, Math.ceil(circumference / 4)));
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * 2 * Math.PI;
    const a1 = ((i + 1) / n) * 2 * Math.PI;
    out.set([cx + rx * Math.cos(a0), cy + ry * Math.sin(a0)], i * 4);
    out.set([cx + rx * Math.cos(a1), cy + ry * Math.sin(a1)], i * 4 + 2);
  }
  return out;
}

const outlines = new WeakMap<Selection, Float32Array>();

function outlineOf(selection: Selection): Float32Array {
  let outline = outlines.get(selection);
  if (!outline) {
    outline = selectionOutline(selection);
    outlines.set(selection, outline);
  }
  return outline;
}

// ------------------------------------------------------------------ module state

let preview: SelectionPreview | null = null;
let previewVersion = 0;
let drawnPreviewVersion = -1;
let animating = false;
let drawnStep = -1;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Shows (or, with null, hides) the outline of a marquee being dragged. */
export function setSelectionPreview(next: SelectionPreview | null): void {
  if (next === null && preview === null) return;
  preview = next;
  previewVersion++;
  notify();
}

export function getSelectionPreview(): SelectionPreview | null {
  return preview;
}

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function currentStep(): number {
  return Math.floor(performance.now() / ANTS_STEP_MS) % STEPS_PER_CYCLE;
}

function scheduleTick(): void {
  if (timer !== null || listeners.size === 0) return;
  const delay = ANTS_STEP_MS - (performance.now() % ANTS_STEP_MS) + 1;
  timer = setTimeout(() => {
    timer = null;
    if (animating) notify();
  }, delay);
}

function stopTick(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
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

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float u_dash;
uniform float u_phase;
out vec4 outColor;
void main() {
  float k = floor((gl_FragCoord.x + gl_FragCoord.y + u_phase) / u_dash);
  float white = mod(k, 2.0);
  outColor = vec4(vec3(white), 1.0);
}
`;

interface Resources {
  program: Program;
  selectionVao: WebGLVertexArrayObject;
  selectionBuffer: WebGLBuffer;
  /** The selection whose outline is in `selectionBuffer`, and its vertex count. */
  uploaded: Selection | null;
  selectionVertices: number;
  previewVao: WebGLVertexArrayObject;
  previewBuffer: WebGLBuffer;
}

const resources = new WeakMap<WebGL2RenderingContext, Resources>();

function vertexArray(gl: WebGL2RenderingContext, program: Program, buffer: WebGLBuffer) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const location = program.attribute('a_position');
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  return vao;
}

function resourcesFor(gl: WebGL2RenderingContext): Resources {
  const existing = resources.get(gl);
  // Objects from before a context loss are dead after the restore.
  if (existing && gl.isProgram(existing.program.program)) return existing;
  const program = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
  const selectionBuffer = gl.createBuffer();
  const previewBuffer = gl.createBuffer();
  const created: Resources = {
    program,
    selectionBuffer,
    selectionVao: vertexArray(gl, program, selectionBuffer),
    uploaded: null,
    selectionVertices: 0,
    previewBuffer,
    previewVao: vertexArray(gl, program, previewBuffer),
  };
  resources.set(gl, created);
  return created;
}

function drawLines(
  gl: WebGL2RenderingContext,
  vao: WebGLVertexArrayObject,
  vertices: number,
): void {
  if (vertices === 0) return;
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.LINES, 0, vertices);
}

function draw(ctx: OverlayPassContext): void {
  const { gl, viewport, docToClip, document } = ctx;
  const selection = document?.selection ?? null;
  const showSelection =
    !!document &&
    !!selection &&
    selection.width === document.width &&
    selection.height === document.height &&
    !(preview?.replaces ?? false);
  const showPreview = !!document && preview !== null;
  drawnPreviewVersion = previewVersion;
  const motion = !reducedMotion();
  const step = motion ? currentStep() : 0;
  drawnStep = step;
  animating = motion && (showSelection || showPreview);
  if (animating) scheduleTick();
  else stopTick();
  if (!showSelection && !showPreview) return;

  const res = resourcesFor(gl);
  const width = Math.round(viewport.canvasWidth);
  const height = Math.round(viewport.canvasHeight);
  const dash = DASH_DEVICE_PX * Math.max(1, Math.round(viewport.devicePixelRatio));
  res.program.use();
  gl.uniformMatrix3fv(res.program.uniform('u_docToClip'), false, docToClip);
  // Half a device pixel right and down (clip y points up).
  gl.uniform2f(res.program.uniform('u_halfPixel'), 1 / width, -1 / height);
  gl.uniform1f(res.program.uniform('u_dash'), dash);
  gl.uniform1f(res.program.uniform('u_phase'), (step * 2 * dash) / STEPS_PER_CYCLE);

  if (showSelection && selection) {
    if (res.uploaded !== selection) {
      const outline = outlineOf(selection);
      gl.bindBuffer(gl.ARRAY_BUFFER, res.selectionBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, outline, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      res.uploaded = selection;
      res.selectionVertices = outline.length / 2;
    }
    drawLines(gl, res.selectionVao, res.selectionVertices);
  }
  if (showPreview && preview) {
    const outline = previewOutline(preview, viewport.zoom);
    gl.bindBuffer(gl.ARRAY_BUFFER, res.previewBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, outline, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    drawLines(gl, res.previewVao, outline.length / 2);
  }
  gl.bindVertexArray(null);
  gl.useProgram(null);
}

export const pass: OverlayPass = {
  id: 'selection',
  order: 100,
  draw,
  isDirty() {
    if (drawnPreviewVersion !== previewVersion) return true;
    return animating && !reducedMotion() && currentStep() !== drawnStep;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) stopTick();
    };
  },
};
