import { createId } from '../../core/document/ops';
import {
  sourceTickAtTimelineFrame,
  type MediaId,
  type MediaSource,
  type TimedClip,
  type TimedMediaStream,
  type Timeline,
} from '../../core/video/timeline';
import { compareToTick, convertTicks } from '../../core/video/time';
import { chooseMediaSource, MediaError } from '../../io/videoMedia';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

function streamFor(source: MediaSource, kind: 'video' | 'audio'): TimedMediaStream | undefined {
  if (kind === 'video') return source.kind === 'video' ? source.video : undefined;
  return source.kind === 'still' ? undefined : source.audio;
}

/**
 * A video-owned audio clip can include silence beyond the embedded stream's extent.
 * Relinking must retain the sampled portion that previously contained sound.
 */
function coversEmbeddedAudio(
  clip: TimedClip,
  timeline: Timeline,
  before: TimedMediaStream,
  after: TimedMediaStream,
): boolean {
  const first = clip.sourceStart;
  const last = convertTicks(
    clip.frames.endFrame - clip.frames.startFrame - 1,
    timeline.frameTimeBase,
    before.timeBase,
    first,
  );
  if (
    compareToTick(last, before.extent.startTick) < 0 ||
    compareToTick(first, before.extent.endTick) >= 0
  ) {
    return true;
  }
  return (
    (after.extent.startTick <= before.extent.startTick ||
      compareToTick(first, after.extent.startTick) >= 0) &&
    (after.extent.endTick >= before.extent.endTick || compareToTick(last, after.extent.endTick) < 0)
  );
}

function compatible(timeline: Timeline, original: MediaSource, replacement: MediaSource): boolean {
  if (original.kind !== replacement.kind) return false;
  return timeline.tracks.every((track) =>
    track.clips.every((clip) => {
      if (clip.sourceId !== original.id || clip.kind === 'still') return true;
      const before = streamFor(original, clip.kind);
      const after = streamFor(replacement, clip.kind);
      if (!before || !after) return false;
      try {
        // Clip origins are expressed in source ticks. Keep their units and both sampled bounds.
        const unit = convertTicks(1, before.timeBase, after.timeBase);
        if (unit.numerator !== unit.denominator) return false;
        if (original.kind === 'video' && clip.kind === 'audio') {
          return coversEmbeddedAudio(clip, timeline, before, after);
        }
        return (
          sourceTickAtTimelineFrame(clip.frames.startFrame, timeline.frameTimeBase, clip, after) !==
            null &&
          sourceTickAtTimelineFrame(
            clip.frames.endFrame - 1,
            timeline.frameTimeBase,
            clip,
            after,
          ) !== null
        );
      } catch (error) {
        if (error instanceof RangeError) return false;
        throw error;
      }
    }),
  );
}

const pending = new WeakMap<AppStore, symbol>();

/** Select a new source or replace an existing source in the active timeline as one history step. */
export async function editMediaSource(
  sourceId?: MediaId,
  signal?: AbortSignal,
  store: AppStore = getAppStore(),
): Promise<boolean> {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null || signal?.aborted) return false;
  const entry = documents[activeDocumentId];
  const timeline = entry?.doc.timeline;
  if (!timeline) return false;
  const original = timeline.sources.find(({ id }) => id === sourceId);
  if (sourceId && !original) return false;

  const request = Symbol();
  pending.set(store, request);
  let invalidated = false;
  const unsubscribe = store.subscribe((state) => {
    const active = state.documents[activeDocumentId];
    if (
      state.activeDocumentId !== activeDocumentId ||
      active?.history !== entry.history ||
      active.doc.timeline !== timeline
    ) {
      invalidated = true;
    }
  });
  const isCurrent = () => !invalidated && !signal?.aborted && pending.get(store) === request;

  try {
    const source = await chooseMediaSource(sourceId ?? (createId() as MediaId));
    if (!isCurrent() || !source) return false;
    if (original && !compatible(timeline, original, source)) {
      throw new MediaError(
        'The replacement must match the media type and cover the existing edits.',
      );
    }
    const sources = original
      ? timeline.sources.map((current) => (current.id === source.id ? source : current))
      : [...timeline.sources, source];
    return commit(
      {
        label: original ? 'Relink Media' : 'Import Media',
        bytes: 0,
        apply: (doc) => (doc.timeline ? { ...doc, timeline: { ...doc.timeline, sources } } : doc),
        revert: (doc) =>
          doc.timeline ? { ...doc, timeline: { ...doc.timeline, sources: timeline.sources } } : doc,
      },
      store,
    );
  } catch (error) {
    if (isCurrent()) throw error;
    return false;
  } finally {
    unsubscribe();
    if (pending.get(store) === request) pending.delete(store);
  }
}
