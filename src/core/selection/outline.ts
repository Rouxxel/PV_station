import type { Selection } from '../document/types';

/** Coverage at or above this byte counts as inside for the outline. */
export const OUTLINE_THRESHOLD = 128;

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
