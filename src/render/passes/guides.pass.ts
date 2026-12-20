// Guides: the document's guides as crisp 1-device-px lines across the whole visible canvas, drawn
// after the composite (and the selection outline) in device space. Never part of the composite,
// so readbacks of the composite and exports are unaffected.
//
// - Colour: static black/white alternating 4-device-px dashes, the canvas-overlay style of
//   AESTHETICS §2/§4 (no accent colour ever touches the canvas; a single colour would vanish on
//   an image of that colour, alternating black/white stays legible on any image).
// - Position: a guide at document coordinate p lands on device column/row
//   `round(pan + p × zoom)`, i.e. on the first device pixel right of (below) that edge at whole
//   zoom levels, like the marching ants.
// - Visibility: `setGuidesVisible` (View > Show Guides) hides the document's guides; the guide
//   being dragged (`setGuideDrag`) is shown either way, and the original of a moved guide is
//   hidden meanwhile. Transient snap lines (`setSnapLines`, the targets a tool drag is currently
//   snapped to) are shown in the same style whether guides are visible or not.
// - Redraws: `isDirty` reports a visibility, drag or snap-line change; `subscribe` listeners are
//   told so the view schedules a frame.

import type { Guide } from '../../core/document/types';
import type { Viewport } from '../../core/geometry/viewport';
import { createProgram, type Program } from '../gl/program';
import type { OverlayPass, OverlayPassContext } from '../renderer';

/** Dash length in device pixels at a device-pixel ratio of 1. */
const DASH_DEVICE_PX = 4;

/** A guide being dragged: a new one (`guideId` null) or an existing one being moved. */
export interface GuideDrag {
  axis: Guide['axis'];
  /** Document px, or null while the pointer is off the canvas (the drop would delete). */
  position: number | null;
  guideId: string | null;
}

/** A transient line marking a snap target during a tool drag. */
export interface SnapLine {
  axis: Guide['axis'];
  /** Document px. */
  position: number;
}

// ------------------------------------------------------------------ module state

let visible = true;
let drag: GuideDrag | null = null;
let snapLines: readonly SnapLine[] = [];
let version = 0;
let drawnVersion = -1;
const listeners = new Set<() => void>();

function changed(): void {
  version++;
  for (const listener of [...listeners]) listener();
}

/** View > Show Guides: shows or hides the document's guides. */
export function setGuidesVisible(next: boolean): void {
  if (visible === next) return;
  visible = next;
  changed();
}

export function getGuidesVisible(): boolean {
  return visible;
}

/** Shows (or, with null, hides) the guide being dragged. */
export function setGuideDrag(next: GuideDrag | null): void {
  if (next === null && drag === null) return;
  if (
    next &&
    drag &&
    next.axis === drag.axis &&
    next.position === drag.position &&
    next.guideId === drag.guideId
  ) {
    return;
  }
  drag = next;
  changed();
}

export function getGuideDrag(): GuideDrag | null {
  return drag;
}

function sameSnapLines(a: readonly SnapLine[], b: readonly SnapLine[]): boolean {
  return (
    a.length === b.length &&
    a.every((line, index) => line.axis === b[index]!.axis && line.position === b[index]!.position)
  );
}

/**
 * Shows the snap targets hit by the current tool drag (null/empty hides them). The pass copies
 * the lines; they are transient overlay state, never document state.
 */
export function setSnapLines(next: readonly SnapLine[] | null): void {
  const lines = next ? next.map((line) => ({ ...line })) : [];
  if (sameSnapLines(lines, snapLines)) return;
  snapLines = lines;
  changed();
}

/** The snap lines currently shown (pass state; assertions may read it during a drag). */
export function getSnapLines(): readonly SnapLine[] {
  return snapLines;
}

/**
 * The device pixel column (axis `x`) or row (axis `y`) a guide at `position` is drawn on.
 * May lie outside the canvas.
 */
export function guideDevicePixel(
  viewport: Viewport,
  axis: Guide['axis'],
  position: number,
): number {
  const pan = axis === 'x' ? viewport.panX : viewport.panY;
  return Math.round(pan + position * viewport.zoom);
}

/**
 * Line segments `[x0, y0, x1, y1, …]` in device px for the given guides: each spans the whole
 * canvas through the centre of its device column or row. Guides off the canvas are skipped.
 */
export function guideSegments(
  viewport: Viewport,
  guides: readonly Pick<Guide, 'axis' | 'position'>[],
): Float32Array {
  const width = Math.round(viewport.canvasWidth);
  const height = Math.round(viewport.canvasHeight);
  const out: number[] = [];
  for (const guide of guides) {
    const pixel = guideDevicePixel(viewport, guide.axis, guide.position);
    if (guide.axis === 'x') {
      if (pixel < 0 || pixel >= width) continue;
      out.push(pixel + 0.5, 0, pixel + 0.5, height);
    } else {
      if (pixel < 0 || pixel >= height) continue;
      out.push(0, pixel + 0.5, width, pixel + 0.5);
    }
  }
  return new Float32Array(out);
}

// ------------------------------------------------------------------ GL resources

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
uniform vec2 u_canvasSize;
void main() {
  vec2 clip = a_position / u_canvasSize * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float u_dash;
out vec4 outColor;
void main() {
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
  // Objects from before a context loss are dead after the restore.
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
  const created: Resources = { program, vao, buffer };
  resources.set(gl, created);
  return created;
}

function draw(ctx: OverlayPassContext): void {
  drawnVersion = version;
  const { gl, viewport, document } = ctx;
  if (!document) return;
  const shown: Pick<Guide, 'axis' | 'position'>[] = visible
    ? document.guides.filter((guide) => guide.id !== drag?.guideId)
    : [];
  if (drag && drag.position !== null) shown.push({ axis: drag.axis, position: drag.position });
  shown.push(...snapLines);
  const segments = guideSegments(viewport, shown);
  if (segments.length === 0) return;

  const res = resourcesFor(gl);
  res.program.use();
  gl.uniform2f(
    res.program.uniform('u_canvasSize'),
    Math.round(viewport.canvasWidth),
    Math.round(viewport.canvasHeight),
  );
  gl.uniform1f(
    res.program.uniform('u_dash'),
    DASH_DEVICE_PX * Math.max(1, Math.round(viewport.devicePixelRatio)),
  );
  gl.bindBuffer(gl.ARRAY_BUFFER, res.buffer);
  gl.bufferData(gl.ARRAY_BUFFER, segments, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindVertexArray(res.vao);
  gl.drawArrays(gl.LINES, 0, segments.length / 2);
  gl.bindVertexArray(null);
  gl.useProgram(null);
}

export const pass: OverlayPass = {
  id: 'guides',
  order: 200,
  draw,
  isDirty() {
    return drawnVersion !== version;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
