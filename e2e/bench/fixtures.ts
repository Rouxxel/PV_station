import {
  defaultCurvesParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../../src/core/adjustments/types.ts';
import type { ExtendedAdjustment } from '../../src/core/adjustments/extended.ts';
import type { AdjustmentType } from '../../src/core/adjustments/types.ts';
import type { AdjustmentParams, BlendMode, GroupBlendMode } from '../../src/core/document/types.ts';

export const BENCH_WIDTH = 3840;
export const BENCH_HEIGHT = 2160;
export const FRAME_TIME_THRESHOLD_MS = 16.7;
export const PNG_OPEN_TIME_THRESHOLD_MS = 2000;
export const PNG_OPEN_MEMORY_THRESHOLD_BYTES = 400 * 1024 ** 2;
export const HISTORY_MEMORY_LIMIT_BYTES = 4 * 1024 ** 3;
export const HISTORY_SCENARIO_STEPS = 60;

export interface BenchPixelLayerSpec {
  kind: 'pixel';
  id: string;
  blendMode: BlendMode;
  opacity: number;
  mask: boolean;
  clipped: boolean;
}

export interface BenchAdjustmentLayerSpec {
  kind: 'adjustment';
  id: string;
  adjustment: AdjustmentParams;
}

export interface BenchGroupLayerSpec {
  kind: 'group';
  id: string;
  blendMode: GroupBlendMode;
  children: BenchLayerSpec[];
}

export type BenchLayerSpec = BenchPixelLayerSpec | BenchAdjustmentLayerSpec | BenchGroupLayerSpec;

export interface BenchDocumentSpec {
  width: number;
  height: number;
  layers: BenchLayerSpec[];
  /** Root adjustment layer selected for the live-slider measurement. */
  sliderLayerId: string;
  /** Bottom pixel layer used for painting, so strokes re-composite the whole stack. */
  paintLayerId: string;
}

function pixel(
  id: string,
  blendMode: BlendMode,
  options: { mask?: boolean; opacity?: number; clipped?: boolean } = {},
): BenchPixelLayerSpec {
  return {
    kind: 'pixel',
    id,
    blendMode,
    opacity: options.opacity ?? 1,
    mask: options.mask ?? false,
    clipped: options.clipped ?? false,
  };
}

function adjustment(id: string, type: AdjustmentType): BenchAdjustmentLayerSpec {
  switch (type) {
    case 'hsl':
      return { kind: 'adjustment', id, adjustment: { type, params: defaultHslParams() } };
    case 'curves':
      return { kind: 'adjustment', id, adjustment: { type, params: defaultCurvesParams() } };
    case 'levels':
      return { kind: 'adjustment', id, adjustment: { type, params: defaultLevelsParams() } };
    case 'exposure':
      throw new Error('The PRD benchmark fixture does not use an Exposure layer');
  }
}

function group(
  id: string,
  blendMode: GroupBlendMode,
  children: BenchLayerSpec[],
): BenchGroupLayerSpec {
  return { kind: 'group', id, blendMode, children };
}

/**
 * The PRD §4 reference document: 10 pixel layers in mixed blend modes (two masked), one Normal
 * group, one Pass Through group, one clipping group (clip-base + clipped) and three adjustments.
 * Every pixel layer is document-sized so compositing cost does not depend on forgiving coverage.
 */
export function benchmarkDocumentSpec(): BenchDocumentSpec {
  return {
    width: BENCH_WIDTH,
    height: BENCH_HEIGHT,
    sliderLayerId: 'adj-hsl-root',
    paintLayerId: 'p01-base',
    layers: [
      pixel('p01-base', 'normal'),
      pixel('p02-multiply', 'multiply'),
      pixel('p03-screen-masked', 'screen', { mask: true, opacity: 0.9 }),
      pixel('p04-overlay-masked', 'overlay', { mask: true, opacity: 0.85 }),
      pixel('p05-clip-base', 'normal'),
      pixel('p06-clipped-hard-light', 'hard-light', { clipped: true }),
      group('group-normal', 'normal', [
        pixel('p07-color-dodge', 'color-dodge'),
        adjustment('adj-curves-normal-group', 'curves'),
      ]),
      group('group-pass-through', 'pass-through', [
        pixel('p08-lighten', 'lighten'),
        adjustment('adj-levels-pass-through', 'levels'),
      ]),
      pixel('p09-difference', 'difference'),
      adjustment('adj-hsl-root', 'hsl'),
      pixel('p10-exclusion', 'exclusion', { opacity: 0.75 }),
    ],
  };
}

/** One 4K pixel layer under nine visible, non-identity extended adjustments. */
export function extendedAdjustmentDocumentSpec(): BenchDocumentSpec {
  const adjustments: ExtendedAdjustment[] = [
    { type: 'contrast', params: { amount: 28 } },
    { type: 'highlights', params: { amount: -34 } },
    { type: 'shadows', params: { amount: 32 } },
    { type: 'lux', params: { amount: 40 } },
    { type: 'warmth', params: { amount: 24 } },
    { type: 'tint', params: { amount: -18 } },
    {
      type: 'splitTone',
      params: { shadowHue: 218, shadowAmount: 42, highlightHue: 55, highlightAmount: 32 },
    },
    { type: 'fade', params: { amount: 23 } },
    { type: 'vignette', params: { amount: 46 } },
  ];
  return {
    width: BENCH_WIDTH,
    height: BENCH_HEIGHT,
    sliderLayerId: 'adj-vignette',
    paintLayerId: 'extended-base',
    layers: [
      pixel('extended-base', 'normal'),
      ...adjustments.map((value): BenchAdjustmentLayerSpec => ({
        kind: 'adjustment',
        id: `adj-${value.type}`,
        adjustment: value,
      })),
    ],
  };
}

export interface BenchFrame {
  /** rAF timestamp: the browser's frame-production time, shared by callbacks in one frame. */
  timestamp: number;
  /** performance.now() immediately before/after the callback ran. */
  start: number;
  end: number;
  duration: number;
  /** WebGL draw calls targeting the canvas (framebuffer null) made by this callback. */
  canvasDraws: number;
  /** Callback end time when canvas draws occurred (0 when this callback drew nothing). */
  canvasEnd: number;
}

export interface BenchInputEvent {
  type: string;
  timeStamp: number;
}

export interface BenchHarnessState {
  canvasDraws: number;
  frames: BenchFrame[];
  inputs: BenchInputEvent[];
}

declare global {
  interface Window {
    __pvBench?: BenchHarnessState;
  }
}

/** Nearest-rank p95, the conservative small-sample percentile used by the benchmark. */
export function percentile95(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]!;
}

/** One record per rAF frame timestamp; canvas-drawing records can be isolated with `rendered`. */
function byTimestamp(frames: readonly BenchFrame[], rendered: boolean): BenchFrame[] {
  const merged = new Map<number, BenchFrame>();
  for (const frame of frames) {
    if (rendered && frame.canvasDraws === 0) continue;
    const existing = merged.get(frame.timestamp);
    if (!existing) {
      merged.set(frame.timestamp, { ...frame });
    } else {
      existing.canvasDraws += frame.canvasDraws;
      existing.duration += frame.duration;
      existing.end = Math.max(existing.end, frame.end);
      existing.canvasEnd = Math.max(existing.canvasEnd, frame.canvasEnd);
    }
  }
  return [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function renderedFrames(frames: readonly BenchFrame[]): BenchFrame[] {
  return byTimestamp(frames, true);
}

/** Intervals between consecutive frames that actually presented a canvas draw. */
export function renderedFrameIntervals(frames: readonly BenchFrame[]): number[] {
  const rendered = renderedFrames(frames);
  const intervals: number[] = [];
  for (let i = 1; i < rendered.length; i++) {
    intervals.push(rendered[i]!.timestamp - rendered[i - 1]!.timestamp);
  }
  return intervals;
}

export interface InputLatency {
  milliseconds: number;
  /** 1 means the pixels were in the first frame after the event; 2 means one frame was missed. */
  framesAfterEvent: number;
}

/** Smallest observed positive rAF interval: the local display quantum for counting missed frames. */
function estimatedFrameInterval(timestamps: readonly number[]): number {
  let minimum = Number.POSITIVE_INFINITY;
  for (let i = 1; i < timestamps.length; i++) {
    const delta = timestamps[i]! - timestamps[i - 1]!;
    if (delta > 0.1) minimum = Math.min(minimum, delta);
  }
  return Number.isFinite(minimum) ? minimum : FRAME_TIME_THRESHOLD_MS;
}

/**
 * Matches synthetic input timestamps to the first frame whose canvas draw finished after them.
 * `canvasEnd` is used because the rAF timestamp is the start of the frame and because the driver
 * callback itself ends after dispatching input. Frame count is measured in display intervals
 * between the event's containing rAF frame and the first painted frame; dividing elapsed rAF time
 * by the observed display quantum accounts for frames in which no rAF callback could run because
 * the main thread was busy. Web content cannot observe the compositor's exact presentation time,
 * so the milliseconds value ends at canvas GPU-command submission — a documented lower bound.
 */
export function inputLatencyMeasurements(
  inputs: readonly BenchInputEvent[],
  frames: readonly BenchFrame[],
): InputLatency[] {
  const timelineFrames = byTimestamp(frames, false);
  const timeline = timelineFrames.map((frame) => frame.timestamp);
  const frameInterval = estimatedFrameInterval(timeline);
  const rendered = renderedFrames(frames);
  const measurements: InputLatency[] = [];
  for (const input of inputs) {
    const first = rendered.find((frame) => frame.canvasEnd >= input.timeStamp);
    if (!first) continue;
    let containingIndex = -1;
    for (let i = timeline.length - 1; i >= 0; i--) {
      if (timeline[i]! <= input.timeStamp) {
        containingIndex = i;
        break;
      }
    }
    const firstIndex = timeline.indexOf(first.timestamp);
    const framesAfterEvent =
      containingIndex >= 0 && firstIndex >= containingIndex
        ? Math.max(0, Math.round((first.timestamp - timeline[containingIndex]!) / frameInterval))
        : 1;
    measurements.push({
      milliseconds: Math.max(0, first.canvasEnd - input.timeStamp),
      framesAfterEvent,
    });
  }
  return measurements;
}

export interface BenchMetricRow {
  metric: string;
  result: string;
  threshold: string;
  pass: boolean;
}

/** A compact plain-text table that survives Playwright's reporter output unchanged. */
export function formatMetricTable(rows: readonly BenchMetricRow[]): string {
  const headings = ['metric', 'result', 'threshold', 'pass/fail'];
  const body = rows.map((row) => [
    row.metric,
    row.result,
    row.threshold,
    row.pass ? 'PASS' : 'FAIL',
  ]);
  const widths = headings.map((heading, column) =>
    Math.max(heading.length, ...body.map((row) => row[column]!.length)),
  );
  const line = (cells: readonly string[]) =>
    `| ${cells.map((cell, column) => cell.padEnd(widths[column]!)).join(' | ')} |`;
  const separator = `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`;
  return [line(headings), separator, ...body.map(line)].join('\n');
}

export function formatMs(value: number): string {
  return `${value.toFixed(2)} ms`;
}

export function formatMiB(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
