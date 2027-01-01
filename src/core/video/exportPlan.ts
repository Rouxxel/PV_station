import { VIDEO_FRAME_RATE } from './presets';
import { quickCutSource, quickCutTrack } from './quickCut';
import { convertTicks, type Rational } from './time';
import type { FrameInterval, Timeline } from './timeline';

export type VideoQuality = 'standard' | 'high';

export interface ExportSpan extends FrameInterval {
  /** Absolute source time in Media Foundation's 100 ns units. */
  readonly sourceTick: Rational;
}

export interface VideoExportPlan {
  readonly sourcePath: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly hasAudio: boolean;
  readonly spans: readonly ExportSpan[];
}

export function createVideoExportPlan(
  timeline: Timeline,
  width: number,
  height: number,
): VideoExportPlan | undefined {
  const track = quickCutTrack(timeline);
  const source = quickCutSource(timeline);
  const frameCount = track?.clips.at(-1)?.frames.endFrame;
  if (
    !source ||
    !track ||
    !frameCount ||
    frameCount > 0xffffffff ||
    timeline.frameTimeBase.numerator !== 1 ||
    timeline.frameTimeBase.denominator !== VIDEO_FRAME_RATE ||
    ![width, height].every((edge) => Number.isSafeInteger(edge) && edge >= 2 && edge % 2 === 0) ||
    Math.max(width, height) > 3840 ||
    Math.min(width, height) > 2160
  )
    return undefined;

  const timeBase = {
    numerator: source.video.timeBase.numerator,
    denominator: source.video.timeBase.denominator,
  };
  try {
    const spans = track.clips.map(({ frames, sourceStart }) => ({
      ...frames,
      sourceTick: convertTicks(sourceStart.numerator, timeBase, {
        numerator: sourceStart.denominator,
        denominator: 10_000_000,
      }),
    }));
    return { sourcePath: source.path, width, height, frameCount, hasAudio: !!source.audio, spans };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

export function exportRates(plan: VideoExportPlan, quality: VideoQuality) {
  const square = plan.width === plan.height;
  const referenceArea = square ? 1080 * 1080 : 1920 * 1080;
  const referenceMegabits = quality === 'high' ? (square ? 6.75 : 12) : square ? 4.5 : 8;
  const video =
    Math.max(
      1,
      Math.round(((referenceMegabits * plan.width * plan.height) / referenceArea) * 2) / 2,
    ) * 1_000_000;
  const audio = plan.hasAudio ? (quality === 'high' ? 256_000 : 192_000) : 0;
  return { video, audio };
}

export function estimateVideoExport(plan: VideoExportPlan, quality: VideoQuality) {
  const duration = plan.frameCount / VIDEO_FRAME_RATE;
  const { video, audio } = exportRates(plan, quality);
  return { duration, bytes: (duration * (video + audio)) / 8 };
}
