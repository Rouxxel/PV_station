import { convertTimestamp, type Rational, type TimeBase } from './time';
import {
  sourceTickAtTimelineFrame,
  type AudioClip,
  type MediaSource,
  type StillClip,
  type Timeline as VideoTimeline,
  type TimedMediaStream,
  type TrackId,
  type VideoClip,
} from './timeline';

type VideoSource = Extract<MediaSource, { kind: 'video' }>;
type StillSource = Extract<MediaSource, { kind: 'still' }>;

type VisualInput =
  | { kind: 'video'; trackId: TrackId; clip: VideoClip; source: VideoSource }
  | { kind: 'still'; trackId: TrackId; clip: StillClip; source: StillSource };

interface AudioInput {
  trackId: TrackId;
  clip: AudioClip;
  source: Exclude<MediaSource, StillSource>;
  stream: TimedMediaStream;
}

export interface CompositionPlan {
  frameTimeBase: TimeBase;
  frameCount: number;
  /** Bottom layer first, independent of which clips cover the current frame. */
  visual: readonly VisualInput[];
  audio: readonly AudioInput[];
}

export type VisualSample =
  | (Extract<VisualInput, { kind: 'video' }> & { tick: Rational })
  | Extract<VisualInput, { kind: 'still' }>;

function embeddedAudio(clip: VideoClip, source: VideoSource, trackId: TrackId): AudioInput | null {
  if (!source.audio || clip.embeddedAudio === 'separate') return null;
  return {
    trackId,
    source,
    stream: source.audio,
    clip: {
      ...clip,
      kind: 'audio',
      sourceStart: convertTimestamp(clip.sourceStart, source.video.timeBase, source.audio.timeBase),
    },
  };
}

/** Stable track order and shared visibility/mute rules for preview and export. */
export function buildCompositionPlan(timeline: VideoTimeline): CompositionPlan {
  const sources = new Map(timeline.sources.map((source) => [source.id, source]));
  const visual: VisualInput[] = [];
  const audio: AudioInput[] = [];
  let frameCount = 0;
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      frameCount = Math.max(frameCount, clip.frames.endFrame);
      const source = sources.get(clip.sourceId);
      if (track.kind === 'video' && track.visible !== false) {
        if (clip.kind === 'video' && source?.kind === 'video') {
          visual.push({ kind: 'video', trackId: track.id, clip, source });
          const embedded = embeddedAudio(clip, source, track.id);
          if (embedded) audio.push(embedded);
        } else if (clip.kind === 'still' && source?.kind === 'still') {
          visual.push({ kind: 'still', trackId: track.id, clip, source });
        }
      } else if (
        track.kind === 'audio' &&
        !track.muted &&
        clip.kind === 'audio' &&
        source &&
        source.kind !== 'still' &&
        source.audio
      ) {
        audio.push({ trackId: track.id, clip, source, stream: source.audio });
      }
    }
  }
  return { frameTimeBase: timeline.frameTimeBase, frameCount, visual, audio };
}

export function evaluateCompositionFrame(plan: CompositionPlan, frame: number) {
  const visual: VisualSample[] = [];
  const audio: (AudioInput & { tick: Rational })[] = [];
  if (!Number.isSafeInteger(frame) || frame < 0 || frame >= plan.frameCount) {
    return { visual, audio };
  }

  for (const input of plan.visual) {
    if (input.kind === 'still') {
      const { startFrame, endFrame } = input.clip.frames;
      if (startFrame <= frame && frame < endFrame) visual.push(input);
      continue;
    }
    const tick = sourceTickAtTimelineFrame(
      frame,
      plan.frameTimeBase,
      input.clip,
      input.source.video,
    );
    if (tick) visual.push({ ...input, tick });
  }
  for (const input of plan.audio) {
    const tick = sourceTickAtTimelineFrame(frame, plan.frameTimeBase, input.clip, input.stream);
    if (tick) audio.push({ ...input, tick });
  }
  return { visual, audio };
}
