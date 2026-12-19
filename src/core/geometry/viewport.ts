/**
 * Pan/zoom state of one document view and the conversions between its coordinate spaces.
 *
 * Spaces:
 * - **document**: image pixels, origin top-left, pixel `(x, y)` covers `[x, x+1) × [y, y+1)`.
 * - **device**: physical canvas pixels (the canvas backing store), origin top-left.
 * - **screen**: CSS pixels relative to the canvas element, origin top-left;
 *   `device = screen × devicePixelRatio`.
 * - **clip**: WebGL clip space of the canvas, `[-1, 1]²` with +y up.
 *
 * `zoom` is device pixels per document pixel, so 1 (100 %) shows one image pixel per
 * physical screen pixel at any display scaling. A document point `d` maps to device
 * `pan + d × zoom`.
 */
export interface Viewport {
  readonly zoom: number;
  /** Device-pixel offset of the document origin within the canvas. */
  readonly panX: number;
  readonly panY: number;
  /** Canvas backing-store size in device pixels. */
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly devicePixelRatio: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** 3×3 matrix in column-major order (as `uniformMatrix3fv` expects), for column vectors. */
export type Mat3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** Zoom change for `zoomAt`: multiply the current zoom, or set it outright. */
export type ZoomChange = { readonly factor: number } | { readonly absolute: number };

export const MIN_ZOOM = 0.01;
export const MAX_ZOOM = 32;

/** Zoom presets (1 %–3200 %) stepped through by `zoomIn`/`zoomOut`, ascending. */
export const ZOOM_PRESETS: readonly number[] = Object.freeze([
  0.01,
  0.02,
  0.03,
  0.04,
  0.05,
  0.0625,
  1 / 12,
  0.125,
  1 / 6,
  0.25,
  1 / 3,
  0.5,
  2 / 3,
  1,
  1.5,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  12,
  16,
  24,
  32,
]);

/** Relative tolerance under which a zoom counts as sitting on a preset. */
const PRESET_EPSILON = 1e-9;

export interface ViewportInit {
  canvasWidth: number;
  canvasHeight: number;
  devicePixelRatio?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}

function requireFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite, got ${value}`);
}

function requireCanvasSize(width: number, height: number): void {
  requireFinite('canvasWidth', width);
  requireFinite('canvasHeight', height);
  if (width < 0 || height < 0) {
    throw new RangeError(`Canvas size must be >= 0, got ${width}×${height}`);
  }
}

function requireDocSize(docW: number, docH: number): void {
  requireFinite('docW', docW);
  requireFinite('docH', docH);
  if (docW <= 0 || docH <= 0) {
    throw new RangeError(`Document size must be > 0, got ${docW}×${docH}`);
  }
}

function make(v: Viewport): Viewport {
  return Object.freeze({ ...v });
}

/** Clamps a zoom to `[MIN_ZOOM, MAX_ZOOM]`. */
export function clampZoom(zoom: number): number {
  if (Number.isNaN(zoom)) throw new RangeError('Zoom must be a number, got NaN');
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function createViewport(init: ViewportInit): Viewport {
  const { canvasWidth, canvasHeight, devicePixelRatio = 1, zoom = 1, panX = 0, panY = 0 } = init;
  requireCanvasSize(canvasWidth, canvasHeight);
  requireFinite('devicePixelRatio', devicePixelRatio);
  if (devicePixelRatio <= 0) {
    throw new RangeError(`devicePixelRatio must be > 0, got ${devicePixelRatio}`);
  }
  requireFinite('panX', panX);
  requireFinite('panY', panY);
  return make({
    zoom: clampZoom(zoom),
    panX,
    panY,
    canvasWidth,
    canvasHeight,
    devicePixelRatio,
  });
}

/** Screen (CSS px) → document coordinates. */
export function screenToDoc(v: Viewport, screen: Point): Point {
  return {
    x: (screen.x * v.devicePixelRatio - v.panX) / v.zoom,
    y: (screen.y * v.devicePixelRatio - v.panY) / v.zoom,
  };
}

/** Document → screen (CSS px) coordinates. */
export function docToScreen(v: Viewport, doc: Point): Point {
  return {
    x: (v.panX + doc.x * v.zoom) / v.devicePixelRatio,
    y: (v.panY + doc.y * v.zoom) / v.devicePixelRatio,
  };
}

/**
 * Changes the zoom (clamped) while keeping the document point under `screenPoint` (CSS px)
 * fixed on screen.
 */
export function zoomAt(v: Viewport, change: ZoomChange, screenPoint: Point): Viewport {
  const target = 'factor' in change ? v.zoom * change.factor : change.absolute;
  requireFinite('zoom', target);
  const zoom = clampZoom(target);
  const deviceX = screenPoint.x * v.devicePixelRatio;
  const deviceY = screenPoint.y * v.devicePixelRatio;
  const docX = (deviceX - v.panX) / v.zoom;
  const docY = (deviceY - v.panY) / v.zoom;
  return make({ ...v, zoom, panX: deviceX - docX * zoom, panY: deviceY - docY * zoom });
}

/** Pans by a screen-space delta in CSS px (the drag distance of the pointer). */
export function panBy(v: Viewport, dxScreen: number, dyScreen: number): Viewport {
  requireFinite('dx', dxScreen);
  requireFinite('dy', dyScreen);
  return make({
    ...v,
    panX: v.panX + dxScreen * v.devicePixelRatio,
    panY: v.panY + dyScreen * v.devicePixelRatio,
  });
}

function centred(v: Viewport, zoom: number, docW: number, docH: number): Viewport {
  return make({
    ...v,
    zoom,
    panX: (v.canvasWidth - docW * zoom) / 2,
    panY: (v.canvasHeight - docH * zoom) / 2,
  });
}

/**
 * Zooms so the whole document fits inside the canvas with `margin` CSS px free on every side,
 * and centres it. The zoom is clamped, so tiny canvases or huge documents may not fully fit.
 */
export function fitToView(v: Viewport, docW: number, docH: number, margin = 0): Viewport {
  requireDocSize(docW, docH);
  requireFinite('margin', margin);
  const inset = Math.max(0, margin) * v.devicePixelRatio * 2;
  const availW = Math.max(0, v.canvasWidth - inset);
  const availH = Math.max(0, v.canvasHeight - inset);
  return centred(v, clampZoom(Math.min(availW / docW, availH / docH)), docW, docH);
}

/** 100 % (one document pixel per device pixel), document centred. */
export function actualPixels(v: Viewport, docW: number, docH: number): Viewport {
  requireDocSize(docW, docH);
  return centred(v, 1, docW, docH);
}

function canvasCentreScreen(v: Viewport): Point {
  return {
    x: v.canvasWidth / 2 / v.devicePixelRatio,
    y: v.canvasHeight / 2 / v.devicePixelRatio,
  };
}

/** Smallest preset strictly above `zoom` (or `MAX_ZOOM`). */
export function nextZoomPreset(zoom: number): number {
  for (const preset of ZOOM_PRESETS) {
    if (preset > zoom * (1 + PRESET_EPSILON)) return preset;
  }
  return MAX_ZOOM;
}

/** Largest preset strictly below `zoom` (or `MIN_ZOOM`). */
export function previousZoomPreset(zoom: number): number {
  for (let i = ZOOM_PRESETS.length - 1; i >= 0; i--) {
    const preset = ZOOM_PRESETS[i]!;
    if (preset < zoom * (1 - PRESET_EPSILON)) return preset;
  }
  return MIN_ZOOM;
}

/** Steps to the next zoom preset, anchored at `screenPoint` (default: canvas centre). */
export function zoomIn(v: Viewport, screenPoint: Point = canvasCentreScreen(v)): Viewport {
  return zoomAt(v, { absolute: nextZoomPreset(v.zoom) }, screenPoint);
}

/** Steps to the previous zoom preset, anchored at `screenPoint` (default: canvas centre). */
export function zoomOut(v: Viewport, screenPoint: Point = canvasCentreScreen(v)): Viewport {
  return zoomAt(v, { absolute: previousZoomPreset(v.zoom) }, screenPoint);
}

/** Resizes the canvas (device px), keeping the document point at the view centre fixed. */
export function setCanvasSize(v: Viewport, canvasWidth: number, canvasHeight: number): Viewport {
  requireCanvasSize(canvasWidth, canvasHeight);
  return make({
    ...v,
    canvasWidth,
    canvasHeight,
    panX: v.panX + (canvasWidth - v.canvasWidth) / 2,
    panY: v.panY + (canvasHeight - v.canvasHeight) / 2,
  });
}

/** Document → device pixels. */
export function docToDeviceMatrix(v: Viewport): Mat3 {
  return [v.zoom, 0, 0, 0, v.zoom, 0, v.panX, v.panY, 1];
}

/** Document → screen (CSS px). */
export function docToScreenMatrix(v: Viewport): Mat3 {
  const s = v.zoom / v.devicePixelRatio;
  return [s, 0, 0, 0, s, 0, v.panX / v.devicePixelRatio, v.panY / v.devicePixelRatio, 1];
}

/** Screen (CSS px) → document. */
export function screenToDocMatrix(v: Viewport): Mat3 {
  const s = v.devicePixelRatio / v.zoom;
  return [s, 0, 0, 0, s, 0, -v.panX / v.zoom, -v.panY / v.zoom, 1];
}

/**
 * Document → WebGL clip space of the canvas (+y up, so document y grows downwards on screen).
 * Requires a non-empty canvas.
 */
export function docToClipMatrix(v: Viewport): Mat3 {
  if (v.canvasWidth <= 0 || v.canvasHeight <= 0) {
    throw new RangeError(`Canvas must be non-empty, got ${v.canvasWidth}×${v.canvasHeight}`);
  }
  const sx = 2 / v.canvasWidth;
  const sy = -2 / v.canvasHeight;
  return [v.zoom * sx, 0, 0, 0, v.zoom * sy, 0, v.panX * sx - 1, v.panY * sy + 1, 1];
}

/** Applies a column-major `Mat3` to a point (affine, w = 1). */
export function applyMat3(m: Mat3, p: Point): Point {
  return { x: m[0] * p.x + m[3] * p.y + m[6], y: m[1] * p.x + m[4] * p.y + m[7] };
}
