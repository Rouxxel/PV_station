import { compareToTick, convertTicks, type Rational, type TimeBase } from './time';

declare const timelineIdKind: unique symbol;

export type MediaId = string & { readonly [timelineIdKind]: 'media' };
export type TrackId = string & { readonly [timelineIdKind]: 'track' };
export type ClipId = string & { readonly [timelineIdKind]: 'clip' };

/** Non-negative safe-integer timeline frame indices in [startFrame, endFrame). */
export interface FrameInterval {
  readonly startFrame: number;
  readonly endFrame: number;
}

/** Signed safe-integer source ticks in [startTick, endTick), in a stream's time base. */
export interface SourceInterval {
  readonly startTick: number;
  readonly endTick: number;
}

export interface TimedMediaStream {
  readonly timeBase: TimeBase;
  /** Original stream extent, which may contain presentation gaps. */
  readonly extent: SourceInterval;
  readonly lastPresentationTick?: number;
  readonly sampleCount?: number;
}

interface VideoMediaStream extends TimedMediaStream {
  readonly width?: number;
  readonly height?: number;
  /** Clockwise display rotation, in degrees. */
  readonly rotation?: number;
  readonly nominalFrameRate?: Rational;
  readonly variableFrameRate?: boolean;
}

interface AudioMediaStream extends TimedMediaStream {
  readonly channels?: number;
  readonly sampleRate?: number;
}

interface MediaSourceBase {
  readonly id: MediaId;
  readonly path: string;
}

export type MediaSource = MediaSourceBase &
  (
    | {
        readonly kind: 'video';
        readonly video: VideoMediaStream;
        readonly audio?: AudioMediaStream;
      }
    | { readonly kind: 'audio'; readonly audio: AudioMediaStream }
    | {
        readonly kind: 'still';
        readonly image?: {
          readonly width: number;
          readonly height: number;
          readonly mime: 'image/png' | 'image/jpeg';
        };
      }
  );

interface ClipBase {
  readonly id: ClipId;
  readonly sourceId: MediaId;
  readonly frames: FrameInterval;
}

interface TimedClipBase extends ClipBase {
  /** Source tick sampled at frames.startFrame, possibly fractional after a trim. */
  readonly sourceStart: Rational;
  /** Reciprocal ID of the linked clip on the other track, when present. */
  readonly linkedClipId?: ClipId;
}

export interface VideoClip extends TimedClipBase {
  readonly kind: 'video';
  /** Embedded audio is managed as its own clip. Older quick cuts omit this field. */
  readonly embeddedAudio?: 'separate';
}

export interface AudioClip extends TimedClipBase {
  readonly kind: 'audio';
}

export type TimedClip = VideoClip | AudioClip;

export interface StillClip extends ClipBase {
  readonly kind: 'still';
}

export type TimelineClip = TimedClip | StillClip;

interface TrackBase {
  readonly id: TrackId;
  readonly locked?: boolean;
}

export type TimelineTrack = TrackBase &
  (
    | {
        readonly kind: 'video';
        readonly visible?: boolean;
        readonly clips: readonly (StillClip | VideoClip)[];
      }
    | {
        readonly kind: 'audio';
        readonly muted?: boolean;
        readonly clips: readonly AudioClip[];
      }
  );

export interface Timeline {
  /** Seconds per timeline frame (1/30 for a 30 fps timeline). */
  readonly frameTimeBase: TimeBase;
  readonly sources: readonly MediaSource[];
  /** Index 0 is the bottom track. */
  readonly tracks: readonly TimelineTrack[];
}

/** Count project frames starting within the half-open source extent. */
export function streamFrameCount(stream: TimedMediaStream, frameTime: TimeBase): number {
  const { extent, timeBase } = stream;
  const numerator =
    (BigInt(extent.endTick) - BigInt(extent.startTick)) *
    BigInt(timeBase.numerator) *
    BigInt(frameTime.denominator);
  const denominator = BigInt(timeBase.denominator) * BigInt(frameTime.numerator);
  const frames = Number((numerator + denominator - 1n) / denominator);
  return Number.isSafeInteger(frames) && frames > 0 ? frames : 0;
}

/**
 * Map a safe-integer timeline frame index to an exact source timestamp in stream ticks.
 * Samples the start of the frame at unit playback speed. Returns null outside the
 * half-open clip or source extent. Negative timeline indices are outside the clip.
 */
export function sourceTickAtTimelineFrame(
  frame: number,
  frameTimeBase: TimeBase,
  clip: TimedClip,
  stream: TimedMediaStream,
): Rational | null {
  const { startFrame, endFrame } = clip.frames;
  if (!Number.isSafeInteger(frame)) {
    throw new RangeError('Timeline frame must be a safe integer');
  }
  if (
    !Number.isSafeInteger(startFrame) ||
    !Number.isSafeInteger(endFrame) ||
    startFrame < 0 ||
    endFrame <= startFrame
  ) {
    throw new RangeError('Clip must have a non-empty interval of non-negative safe frame indices');
  }
  if (frame < startFrame || frame >= endFrame) return null;

  const tick = convertTicks(frame - startFrame, frameTimeBase, stream.timeBase, clip.sourceStart);
  if (compareToTick(tick, stream.extent.startTick) < 0) return null;
  if (compareToTick(tick, stream.extent.endTick) >= 0) return null;
  return tick;
}

/**
 * Find the source frame covering an exact source tick. Intervals must be non-empty,
 * ordered by increasing presentation start, and non-overlapping. They may have gaps.
 * Returns the original interval (including any decoder metadata) or null in a gap.
 */
export function selectPresentationFrame<Frame extends SourceInterval>(
  frames: readonly Frame[],
  tick: Rational,
): Frame | null {
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const frame = frames[middle]!;
    if (compareToTick(tick, frame.startTick) < 0) {
      high = middle;
    } else if (compareToTick(tick, frame.endTick) >= 0) {
      low = middle + 1;
    } else {
      return frame;
    }
  }
  return null;
}

/**
 * Shared seek, step, and export sampling for a timed clip at a timeline frame index.
 * Use the clip's stream and its original presentation intervals in source ticks.
 * Returns the interval covering the mapped timestamp or null outside coverage.
 */
export function selectTimelineFrame<Frame extends SourceInterval>(
  frame: number,
  frameTimeBase: TimeBase,
  clip: TimedClip,
  stream: TimedMediaStream,
  presentationFrames: readonly Frame[],
): Frame | null {
  const tick = sourceTickAtTimelineFrame(frame, frameTimeBase, clip, stream);
  return tick === null ? null : selectPresentationFrame(presentationFrames, tick);
}
