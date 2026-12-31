import { convertTicks, type TimeBase } from './time';
import {
  sourceTickAtTimelineFrame,
  type ClipId,
  type FrameInterval,
  type MediaSource,
  type TimedClip,
  type Timeline,
  type TimelineTrack,
  type TrackId,
} from './timeline';

export type QuickCutSource = Extract<MediaSource, { kind: 'video' }>;
export type QuickCutClip = TimedClip & { readonly kind: 'video' };
type QuickCutTrack = Omit<Extract<TimelineTrack, { kind: 'video' }>, 'clips'> & {
  readonly clips: readonly QuickCutClip[];
};

/** This editor handles one video track with clips from a single source. */
export function quickCutTrack(timeline: Timeline): QuickCutTrack | undefined {
  const track = timeline.tracks[0];
  const sourceId = track?.clips[0]?.sourceId;
  if (
    timeline.tracks.length !== 1 ||
    track?.kind !== 'video' ||
    sourceId === undefined ||
    !track.clips.every(
      (clip, index) =>
        clip.kind === 'video' &&
        clip.sourceId === sourceId &&
        (index === 0 || clip.frames.startFrame >= track.clips[index - 1]!.frames.endFrame),
    )
  ) {
    return undefined;
  }
  return track as QuickCutTrack;
}

export function quickCutSource(timeline: Timeline): QuickCutSource | undefined {
  const sourceId = quickCutTrack(timeline)?.clips[0]?.sourceId;
  return timeline.sources.find(
    (source): source is QuickCutSource => source.kind === 'video' && source.id === sourceId,
  );
}

/** Number of project frames whose starts fit within the half-open source extent. */
export function sourceFrameCount(source: QuickCutSource, timeBase: TimeBase): number {
  const { extent, timeBase: sourceTime } = source.video;
  const dividend =
    (BigInt(extent.endTick) - BigInt(extent.startTick)) *
    BigInt(sourceTime.numerator) *
    BigInt(timeBase.denominator);
  const divisor = BigInt(sourceTime.denominator) * BigInt(timeBase.numerator);
  const frames = Number((dividend + divisor - 1n) / divisor);
  return Number.isSafeInteger(frames) && frames > 0 ? frames : 0;
}

export function sourceFrameRange(
  clip: QuickCutClip,
  source: QuickCutSource,
  frameTime: TimeBase,
): FrameInterval {
  const { timeBase, extent } = source.video;
  const { numerator, denominator } = clip.sourceStart;
  const offset = BigInt(numerator) - BigInt(extent.startTick) * BigInt(denominator);
  const dividend = offset * BigInt(timeBase.numerator) * BigInt(frameTime.denominator);
  const divisor = BigInt(denominator) * BigInt(timeBase.denominator) * BigInt(frameTime.numerator);
  const startFrame = Number(dividend / divisor);
  return { startFrame, endFrame: startFrame + (clip.frames.endFrame - clip.frames.startFrame) };
}

export function startQuickCut(
  timeline: Timeline,
  source: QuickCutSource,
  trackId: TrackId,
  clipId: ClipId,
): Timeline | undefined {
  if (timeline.tracks.length > 0 || !timeline.sources.includes(source)) return undefined;
  const endFrame = sourceFrameCount(source, timeline.frameTimeBase);
  if (!endFrame) return undefined;
  const clip: QuickCutClip = {
    id: clipId,
    sourceId: source.id,
    kind: 'video',
    frames: { startFrame: 0, endFrame },
    sourceStart: { numerator: source.video.extent.startTick, denominator: 1 },
  };
  return { ...timeline, tracks: [{ id: trackId, kind: 'video', clips: [clip] }] };
}

/** A trim preserves the position of surviving frames. Split neighbors constrain extension. */
export function trimQuickCut(
  timeline: Timeline,
  id: ClipId,
  range: FrameInterval,
): Timeline | undefined {
  const track = quickCutTrack(timeline);
  const source = quickCutSource(timeline);
  if (!track || !source) return undefined;
  const index = track.clips.findIndex((clip) => clip.id === id);
  const clip = track.clips[index];
  if (!clip) return undefined;
  const original = sourceFrameRange(clip, source, timeline.frameTimeBase);
  if (
    !Number.isSafeInteger(range.startFrame) ||
    !Number.isSafeInteger(range.endFrame) ||
    range.startFrame < 0 ||
    range.endFrame > sourceFrameCount(source, timeline.frameTimeBase) ||
    range.endFrame <= range.startFrame ||
    (range.startFrame === original.startFrame && range.endFrame === original.endFrame)
  ) {
    return undefined;
  }
  const shift = range.startFrame - original.startFrame;
  const startFrame = clip.frames.startFrame + shift;
  const endFrame = startFrame + range.endFrame - range.startFrame;
  if (
    !Number.isSafeInteger(endFrame) ||
    startFrame < (track.clips[index - 1]?.frames.endFrame ?? 0) ||
    endFrame > (track.clips[index + 1]?.frames.startFrame ?? Infinity)
  ) {
    return undefined;
  }
  const sourceStart = convertTicks(
    shift,
    timeline.frameTimeBase,
    source.video.timeBase,
    clip.sourceStart,
  );
  const clips = track.clips.map((current) =>
    current.id === id ? { ...clip, frames: { startFrame, endFrame }, sourceStart } : current,
  );
  return { ...timeline, tracks: [{ ...track, clips }] };
}

export function splitQuickCut(
  timeline: Timeline,
  id: ClipId,
  frame: number,
  nextId: ClipId,
): Timeline | undefined {
  const track = quickCutTrack(timeline);
  const source = quickCutSource(timeline);
  if (!track || !source || !Number.isSafeInteger(frame)) return undefined;
  const index = track.clips.findIndex((clip) => clip.id === id);
  const clip = track.clips[index];
  if (!clip || frame <= clip.frames.startFrame || frame >= clip.frames.endFrame) return undefined;
  const sourceStart = sourceTickAtTimelineFrame(frame, timeline.frameTimeBase, clip, source.video);
  if (!sourceStart || track.clips.some((current) => current.id === nextId)) return undefined;
  const first = { ...clip, frames: { ...clip.frames, endFrame: frame } };
  const second = {
    ...clip,
    id: nextId,
    frames: { ...clip.frames, startFrame: frame },
    sourceStart,
  };
  return {
    ...timeline,
    tracks: [
      {
        ...track,
        clips: [...track.clips.slice(0, index), first, second, ...track.clips.slice(index + 1)],
      },
    ],
  };
}
