// Tolerance flood fill (shared by the Magic Wand and the Paint Bucket).
//
// `floodFill` returns a coverage mask (one byte per pixel, row-major, 0 = outside, 255 = inside)
// for a straight-alpha RGBA8 buffer. It never mutates its input.
//
// Matching (Photoshop-like): a pixel matches when the largest per-channel absolute difference
// between it and the seed colour, over R, G, B and A, is ≤ `tolerance` (0–255). Tolerance 0
// selects exactly the seed colour; 255 selects everything.
//
// Contiguous mode selects the 4-connected region of matching pixels around the seed, using an
// iterative scanline fill (an explicit stack of span seeds, no recursion), so every pixel is
// visited a bounded number of times: O(n). Global mode selects every matching pixel.
//
// Anti-alias softens the boundary with a 1-px edge blur: the binary result is filtered with a 3×3
// box (canvas edges repeat the border pixel). Interior pixels stay 255, pixels with no selected
// neighbour stay 0, and pixels along the edge get partial coverage (a straight edge becomes
// 170 / 85 across the boundary). The blur preserves the total coverage, so straight edges keep
// their position.
//
// A seed outside the buffer yields an empty mask.

export interface FloodFillOptions {
  /** Largest accepted per-channel difference to the seed colour, 0–255 (default 32). */
  tolerance?: number;
  /** Only the 4-connected region around the seed (true, default) or every matching pixel. */
  contiguous?: boolean;
  /** Soften the boundary with a 1-px edge blur (default true). */
  antiAlias?: boolean;
}

/** Magic Wand / Paint Bucket tolerance limit (PRD: 0–255). */
export const MAX_TOLERANCE = 255;

function checkBuffer(rgba: ArrayLike<number>, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`invalid buffer size ${width}×${height}`);
  }
  if (rgba.length < width * height * 4) {
    throw new RangeError(`rgba has ${rgba.length} bytes, expected ${width * height * 4}`);
  }
}

/**
 * Selects the pixels similar to the seed pixel (`x`, `y`; fractional coordinates are floored).
 * Returns a new `width * height` coverage mask.
 */
export function floodFill(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  options: FloodFillOptions = {},
): Uint8Array {
  checkBuffer(rgba, width, height);
  const mask = new Uint8Array(width * height);
  const sx = Math.floor(x);
  const sy = Math.floor(y);
  if (!(sx >= 0 && sx < width && sy >= 0 && sy < height)) return mask;

  const rawTolerance = options.tolerance ?? 32;
  const tolerance = Number.isFinite(rawTolerance)
    ? Math.min(MAX_TOLERANCE, Math.max(0, Math.round(rawTolerance)))
    : 0;
  const contiguous = options.contiguous ?? true;
  const antiAlias = options.antiAlias ?? true;

  // Matching pixels, computed once in a single pass (1 = matches and not filled yet).
  const s = (sy * width + sx) * 4;
  const r0 = rgba[s]!;
  const g0 = rgba[s + 1]!;
  const b0 = rgba[s + 2]!;
  const a0 = rgba[s + 3]!;
  const open = new Uint8Array(width * height);
  for (let p = 0, o = 0; p < open.length; p++, o += 4) {
    if (
      Math.abs(rgba[o]! - r0) <= tolerance &&
      Math.abs(rgba[o + 1]! - g0) <= tolerance &&
      Math.abs(rgba[o + 2]! - b0) <= tolerance &&
      Math.abs(rgba[o + 3]! - a0) <= tolerance
    ) {
      open[p] = 1;
    }
  }

  if (contiguous) {
    scanlineFill(open, mask, width, height, sx, sy);
  } else {
    for (let p = 0; p < mask.length; p++) if (open[p]) mask[p] = 255;
  }
  return antiAlias ? edgeBlur(mask, width, height) : mask;
}

/**
 * 4-connected scanline fill from (sx, sy) over the `open` pixels (cleared as they are filled).
 * The stack holds span seeds (x, y); each popped seed is widened to its full open run, the run is
 * filled, and the start of every open run directly above and below it is pushed.
 */
function scanlineFill(
  open: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  sx: number,
  sy: number,
): void {
  const stack: number[] = [sx, sy];
  while (stack.length > 0) {
    const y = stack.pop()!;
    const x = stack.pop()!;
    const row = y * width;
    if (open[row + x] === 0) continue;
    let left = row + x;
    while (left > row && open[left - 1] !== 0) left--;
    let right = row + x;
    const rowEnd = row + width - 1;
    while (right < rowEnd && open[right + 1] !== 0) right++;
    open.fill(0, left, right + 1);
    mask.fill(255, left, right + 1);
    if (y > 0) pushRuns(stack, open, left - width, right - width, row - width, y - 1);
    if (y < height - 1) pushRuns(stack, open, left + width, right + width, row + width, y + 1);
  }
}

/** Pushes the first pixel of every open run within indices [from, to] of row `y`. */
function pushRuns(
  stack: number[],
  open: Uint8Array,
  from: number,
  to: number,
  row: number,
  y: number,
): void {
  for (let p = from; p <= to; p++) {
    if (open[p] === 0) continue;
    stack.push(p - row, y);
    while (p < to && open[p + 1] !== 0) p++;
  }
}

/** round(v / 9) for v = 255 · (selected pixels in a 3×3 window), v ≤ 9 · 255. */
const BLUR_LUT = Uint8Array.from({ length: 9 * 255 + 1 }, (_, v) => Math.round(v / 9));

/** 3×3 box blur of a binary (0 / 255) mask with clamped edges, rounded to nearest. */
function edgeBlur(mask: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  if (mask.length === 0) return out;
  // Horizontal pass: sum of each 1×3 window (0, 255, 510 or 765).
  const sums = new Uint16Array(mask.length);
  const lastX = width - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const end = row + lastX;
    if (lastX === 0) {
      sums[row] = 3 * mask[row]!;
      continue;
    }
    sums[row] = 2 * mask[row]! + mask[row + 1]!;
    for (let p = row + 1; p < end; p++) sums[p] = mask[p - 1]! + mask[p]! + mask[p + 1]!;
    sums[end] = mask[end - 1]! + 2 * mask[end]!;
  }
  // Vertical pass over the row sums.
  const lastY = height - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const up = (y > 0 ? y - 1 : 0) * width;
    const down = (y < lastY ? y + 1 : lastY) * width;
    for (let x = 0; x < width; x++) {
      out[row + x] = BLUR_LUT[sums[up + x]! + sums[row + x]! + sums[down + x]!]!;
    }
  }
  return out;
}
