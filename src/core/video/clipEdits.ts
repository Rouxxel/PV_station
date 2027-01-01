import { compareToTick, convertTicks, convertTimestamp } from './time';
import {
  streamFrameCount,
  type AudioClip,
  type ClipId,
  type FrameInterval,
  type MediaId,
  type MediaSource,
  type StillClip,
  type TimedMediaStream,
  type Timeline,
  type TimelineClip,
  type TimelineTrack,
  type TrackId,
  type VideoClip,
} from './timeline';

export type TimelineEdit =
  | { type: 'add-track'; kind: TimelineTrack['kind']; index?: number }
  | { type: 'add-clip'; sourceId: MediaId; trackId: TrackId; frame: number; audioTrackId?: TrackId }
  | {
      type: 'move-clips';
      clipIds: readonly ClipId[];
      offset: number;
      destination?: { clipId: ClipId; trackId: TrackId };
    }
  | { type: 'trim-clip'; clipId: ClipId; frames: FrameInterval }
  | { type: 'split-clips'; clipIds: readonly ClipId[]; frame: number }
  | { type: 'delete-clips'; clipIds: readonly ClipId[] }
  | { type: 'detach-audio'; clipId: ClipId; audioTrackId?: TrackId }
  | { type: 'reorder-track'; trackId: TrackId; index: number }
  | { type: 'set-track-lock'; trackId: TrackId; locked: boolean }
  | { type: 'set-track-visibility'; trackId: TrackId; visible: boolean }
  | { type: 'set-track-mute'; trackId: TrackId; muted: boolean };

export interface TimelineEditIds {
  clip(): ClipId;
  track(): TrackId;
}

interface Placement {
  readonly trackId: TrackId;
  readonly clip: TimelineClip;
}

function frameIndex(frame: number): boolean {
  return Number.isSafeInteger(frame) && frame >= 0;
}

function trackAt(timeline: Timeline, trackId: TrackId): TimelineTrack | undefined {
  return timeline.tracks.find(({ id }) => id === trackId);
}

function sourceAt(timeline: Timeline, sourceId: MediaId): MediaSource | undefined {
  return timeline.sources.find(({ id }) => id === sourceId);
}

function positionOf(timeline: Timeline, clipId: ClipId): Placement | undefined {
  for (const track of timeline.tracks) {
    const clip = track.clips.find(({ id }) => id === clipId);
    if (clip) return { trackId: track.id, clip };
  }
  return undefined;
}

function selectedWithLinks(
  timeline: Timeline,
  clipIds: readonly ClipId[],
): Placement[] | undefined {
  const selected = new Map<ClipId, Placement>();
  for (const id of clipIds) {
    if (selected.has(id)) continue;
    const placement = positionOf(timeline, id);
    if (!placement) return undefined;
    const { clip } = placement;
    selected.set(clip.id, placement);
    if (clip.kind === 'still' || clip.linkedClipId === undefined) continue;
    const linked = positionOf(timeline, clip.linkedClipId);
    if (
      !linked ||
      linked.clip.kind === 'still' ||
      linked.clip.kind === clip.kind ||
      linked.clip.linkedClipId !== clip.id ||
      linked.clip.sourceId !== clip.sourceId ||
      linked.clip.frames.startFrame !== clip.frames.startFrame ||
      linked.clip.frames.endFrame !== clip.frames.endFrame
    ) {
      return undefined;
    }
    selected.set(linked.clip.id, linked);
  }
  return [...selected.values()];
}

function trackClips(
  track: TimelineTrack,
  clips: readonly TimelineClip[],
): TimelineTrack | undefined {
  if (track.kind === 'audio') {
    return clips.every((clip): clip is AudioClip => clip.kind === 'audio')
      ? { ...track, clips }
      : undefined;
  }
  return clips.every((clip): clip is VideoClip | StillClip => clip.kind !== 'audio')
    ? { ...track, clips }
    : undefined;
}

/** Validate every touched track before returning a replacement for the timeline. */
function replaceClips(
  timeline: Timeline,
  removed: readonly Placement[],
  added: readonly Placement[],
): Timeline | undefined {
  if (removed.length === 0 && added.length === 0) return undefined;

  const removedIds = new Set(removed.map(({ clip }) => clip.id));
  const touched = new Set([...removed, ...added].map(({ trackId }) => trackId));
  const insertions = new Map<TrackId, TimelineClip[]>();
  const knownIds = new Set<ClipId>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (!removedIds.has(clip.id)) knownIds.add(clip.id);
    }
  }
  for (const { trackId, clip } of added) {
    if (knownIds.has(clip.id)) return undefined;
    knownIds.add(clip.id);
    const clips = insertions.get(trackId);
    if (clips) clips.push(clip);
    else insertions.set(trackId, [clip]);
  }

  const tracks: TimelineTrack[] = [];
  for (const track of timeline.tracks) {
    if (!touched.delete(track.id)) {
      tracks.push(track);
      continue;
    }
    if (track.locked) return undefined;
    const clips = [
      ...track.clips.filter(({ id }) => !removedIds.has(id)),
      ...(insertions.get(track.id) ?? []),
    ].sort((left, right) => left.frames.startFrame - right.frames.startFrame);
    let end = 0;
    for (const { frames } of clips) {
      if (
        !frameIndex(frames.startFrame) ||
        !frameIndex(frames.endFrame) ||
        frames.startFrame < end ||
        frames.endFrame <= frames.startFrame
      ) {
        return undefined;
      }
      end = frames.endFrame;
    }
    const changed = trackClips(track, clips);
    if (!changed) return undefined;
    tracks.push(changed);
  }

  return touched.size > 0 ? undefined : { ...timeline, tracks };
}

function addTrack(
  timeline: Timeline,
  kind: TimelineTrack['kind'],
  index: number,
  id: TrackId,
): Timeline | undefined {
  if (!frameIndex(index) || index > timeline.tracks.length || trackAt(timeline, id))
    return undefined;
  const tracks = [...timeline.tracks];
  tracks.splice(index, 0, { id, kind, clips: [] });
  return { ...timeline, tracks };
}

function fits(track: TimelineTrack, frames: FrameInterval): boolean {
  return (
    !track.locked &&
    track.clips.every(
      ({ frames: occupied }) =>
        frames.endFrame <= occupied.startFrame || frames.startFrame >= occupied.endFrame,
    )
  );
}

function audioDestination(
  timeline: Timeline,
  frames: FrameInterval,
  requested: TrackId | undefined,
  ids: TimelineEditIds,
): { timeline: Timeline; trackId: TrackId } | undefined {
  if (requested !== undefined) {
    const track = trackAt(timeline, requested);
    return track?.kind === 'audio' && fits(track, frames)
      ? { timeline, trackId: track.id }
      : undefined;
  }
  const track = timeline.tracks.find(
    (candidate) => candidate.kind === 'audio' && fits(candidate, frames),
  );
  if (track) return { timeline, trackId: track.id };
  const trackId = ids.track();
  const expanded = addTrack(timeline, 'audio', timeline.tracks.length, trackId);
  return expanded ? { timeline: expanded, trackId } : undefined;
}

function embeddedAudio(
  video: VideoClip,
  source: Extract<MediaSource, { kind: 'video' }> & { audio: TimedMediaStream },
  id: ClipId,
): AudioClip {
  return {
    id,
    sourceId: video.sourceId,
    kind: 'audio',
    frames: video.frames,
    sourceStart: convertTimestamp(video.sourceStart, source.video.timeBase, source.audio.timeBase),
  };
}

function addClip(
  timeline: Timeline,
  edit: Extract<TimelineEdit, { type: 'add-clip' }>,
  ids: TimelineEditIds,
): Timeline | undefined {
  const source = sourceAt(timeline, edit.sourceId);
  const track = trackAt(timeline, edit.trackId);
  if (!source || !track || track.locked || !frameIndex(edit.frame)) return undefined;
  if ((source.kind === 'audio') !== (track.kind === 'audio')) return undefined;
  if (edit.audioTrackId !== undefined && (source.kind !== 'video' || !source.audio))
    return undefined;

  const base = { id: ids.clip(), sourceId: source.id };
  if (source.kind === 'still') {
    const length = convertTicks(5, { numerator: 1, denominator: 1 }, timeline.frameTimeBase);
    const endFrame = edit.frame + Math.ceil(length.numerator / length.denominator);
    return replaceClips(
      timeline,
      [],
      [
        {
          trackId: track.id,
          clip: { ...base, kind: 'still', frames: { startFrame: edit.frame, endFrame } },
        },
      ],
    );
  }
  const stream = source.kind === 'video' ? source.video : source.audio;
  const frames = {
    startFrame: edit.frame,
    endFrame: edit.frame + streamFrameCount(stream, timeline.frameTimeBase),
  };
  const sourceStart = { numerator: stream.extent.startTick, denominator: 1 };
  if (source.kind === 'audio') {
    return replaceClips(
      timeline,
      [],
      [{ trackId: track.id, clip: { ...base, kind: 'audio', frames, sourceStart } }],
    );
  }
  const video: VideoClip = { ...base, kind: 'video', frames, sourceStart };
  if (!source.audio) return replaceClips(timeline, [], [{ trackId: track.id, clip: video }]);
  const audioTrack = audioDestination(timeline, frames, edit.audioTrackId, ids);
  if (!audioTrack) return undefined;
  const sound = embeddedAudio(video, { ...source, audio: source.audio }, ids.clip());
  return replaceClips(
    audioTrack.timeline,
    [],
    [
      { trackId: track.id, clip: { ...video, linkedClipId: sound.id, embeddedAudio: 'separate' } },
      { trackId: audioTrack.trackId, clip: { ...sound, linkedClipId: video.id } },
    ],
  );
}

function moveClips(
  timeline: Timeline,
  edit: Extract<TimelineEdit, { type: 'move-clips' }>,
): Timeline | undefined {
  const { destination, offset } = edit;
  if (!Number.isSafeInteger(offset)) return undefined;
  const selected = selectedWithLinks(timeline, edit.clipIds);
  if (!selected?.length || (destination && !edit.clipIds.includes(destination.clipId)))
    return undefined;
  const movingTrack = selected.find(({ clip }) => clip.id === destination?.clipId)?.trackId;
  if (offset === 0 && (!destination || movingTrack === destination.trackId)) return undefined;
  return replaceClips(
    timeline,
    selected,
    selected.map(({ trackId, clip }) => ({
      trackId: destination?.clipId === clip.id ? destination.trackId : trackId,
      clip: {
        ...clip,
        frames: {
          startFrame: clip.frames.startFrame + offset,
          endFrame: clip.frames.endFrame + offset,
        },
      },
    })),
  );
}

function trimClip(
  timeline: Timeline,
  clip: TimelineClip,
  frames: FrameInterval,
): TimelineClip | undefined {
  if (clip.kind === 'still') return { ...clip, frames };
  const source = sourceAt(timeline, clip.sourceId);
  if (!source || source.kind === 'still') return undefined;
  const stream =
    clip.kind === 'video' ? (source.kind === 'video' ? source.video : undefined) : source.audio;
  if (!stream) return undefined;
  const offset = frames.startFrame - clip.frames.startFrame;
  const sourceStart = convertTicks(
    offset,
    timeline.frameTimeBase,
    stream.timeBase,
    clip.sourceStart,
  );
  const last = convertTicks(
    frames.endFrame - frames.startFrame - 1,
    timeline.frameTimeBase,
    stream.timeBase,
    sourceStart,
  );

  // Embedded audio shares the original video range and plays silence outside its own extent.
  const bounds = clip.kind === 'audio' && source.kind === 'video' ? source.video : stream;
  const firstInBounds = convertTimestamp(sourceStart, stream.timeBase, bounds.timeBase);
  const lastInBounds = convertTimestamp(last, stream.timeBase, bounds.timeBase);
  if (
    compareToTick(firstInBounds, bounds.extent.startTick) < 0 ||
    compareToTick(lastInBounds, bounds.extent.endTick) >= 0
  )
    return undefined;
  return { ...clip, frames, sourceStart };
}

function trimSelection(
  timeline: Timeline,
  clipId: ClipId,
  frames: FrameInterval,
): Timeline | undefined {
  if (
    !frameIndex(frames.startFrame) ||
    !frameIndex(frames.endFrame) ||
    frames.endFrame <= frames.startFrame
  ) {
    return undefined;
  }
  const selected = selectedWithLinks(timeline, [clipId]);
  const original = selected?.[0]?.clip.frames;
  if (
    !selected ||
    !original ||
    (original.startFrame === frames.startFrame && original.endFrame === frames.endFrame)
  ) {
    return undefined;
  }
  const replacements: Placement[] = [];
  for (const { trackId, clip } of selected) {
    const changed = trimClip(timeline, clip, frames);
    if (!changed) return undefined;
    replacements.push({ trackId, clip: changed });
  }
  return replaceClips(timeline, selected, replacements);
}

function splitSelection(
  timeline: Timeline,
  clipIds: readonly ClipId[],
  frame: number,
  ids: TimelineEditIds,
): Timeline | undefined {
  if (!frameIndex(frame)) return undefined;
  const selected = selectedWithLinks(timeline, clipIds);
  if (!selected) return undefined;
  const splitting = selected.filter(
    ({ clip: { frames } }) => frames.startFrame < frame && frame < frames.endFrame,
  );
  const rightIds = new Map(splitting.map(({ clip }) => [clip.id, ids.clip()]));
  const replacements: Placement[] = [];
  for (const { trackId, clip } of splitting) {
    const second = trimClip(timeline, clip, { ...clip.frames, startFrame: frame });
    if (!second) return undefined;
    const right = { ...second, id: rightIds.get(clip.id)! };
    const rightClip =
      right.kind !== 'still' && right.linkedClipId !== undefined
        ? { ...right, linkedClipId: rightIds.get(right.linkedClipId)! }
        : right;
    replacements.push(
      { trackId, clip: { ...clip, frames: { ...clip.frames, endFrame: frame } } },
      { trackId, clip: rightClip },
    );
  }
  return replaceClips(timeline, splitting, replacements);
}

function detachAudio(
  timeline: Timeline,
  clipId: ClipId,
  requested: TrackId | undefined,
  ids: TimelineEditIds,
): Timeline | undefined {
  const selected = selectedWithLinks(timeline, [clipId]);
  if (!selected?.length) return undefined;
  if (selected.length === 2) {
    if (requested !== undefined) return undefined;
    return replaceClips(
      timeline,
      selected,
      selected.map(({ trackId, clip }) => {
        if (clip.kind === 'still') return { trackId, clip };
        return { trackId, clip: { ...clip, linkedClipId: undefined } };
      }),
    );
  }
  // Quick cuts created before multitrack keep their audio embedded until detach.
  const { trackId, clip } = selected[0]!;
  if (
    clip.kind !== 'video' ||
    clip.embeddedAudio === 'separate' ||
    trackAt(timeline, trackId)?.locked
  ) {
    return undefined;
  }
  const source = sourceAt(timeline, clip.sourceId);
  if (source?.kind !== 'video' || !source.audio) return undefined;
  const destination = audioDestination(timeline, clip.frames, requested, ids);
  if (!destination) return undefined;
  return replaceClips(destination.timeline, selected, [
    { trackId, clip: { ...clip, embeddedAudio: 'separate' } },
    {
      trackId: destination.trackId,
      clip: embeddedAudio(clip, { ...source, audio: source.audio }, ids.clip()),
    },
  ]);
}

function reorderTrack(timeline: Timeline, trackId: TrackId, index: number): Timeline | undefined {
  const from = timeline.tracks.findIndex(({ id }) => id === trackId);
  if (!frameIndex(index) || index >= timeline.tracks.length || from < 0 || from === index)
    return undefined;
  const affected = timeline.tracks.slice(Math.min(from, index), Math.max(from, index) + 1);
  if (affected.some(({ locked }) => locked)) return undefined;
  const tracks = [...timeline.tracks];
  const [track] = tracks.splice(from, 1);
  tracks.splice(index, 0, track!);
  return { ...timeline, tracks };
}

function setTrackFlag(
  timeline: Timeline,
  edit: Extract<
    TimelineEdit,
    { type: 'set-track-lock' | 'set-track-visibility' | 'set-track-mute' }
  >,
): Timeline | undefined {
  const track = trackAt(timeline, edit.trackId);
  if (!track) return undefined;
  let changed: TimelineTrack;
  switch (edit.type) {
    case 'set-track-lock':
      if ((track.locked ?? false) === edit.locked) return undefined;
      changed = { ...track, locked: edit.locked };
      break;
    case 'set-track-visibility':
      if (track.kind !== 'video' || (track.visible ?? true) === edit.visible) return undefined;
      changed = { ...track, visible: edit.visible };
      break;
    case 'set-track-mute':
      if (track.kind !== 'audio' || (track.muted ?? false) === edit.muted) return undefined;
      changed = { ...track, muted: edit.muted };
      break;
  }
  return {
    ...timeline,
    tracks: timeline.tracks.map((current) => (current.id === track.id ? changed : current)),
  };
}

/** Return a complete edit, or undefined for a rejected request or no change. */
export function applyTimelineEdit(
  timeline: Timeline,
  edit: TimelineEdit,
  ids: TimelineEditIds,
): Timeline | undefined {
  try {
    switch (edit.type) {
      case 'add-track':
        return addTrack(timeline, edit.kind, edit.index ?? timeline.tracks.length, ids.track());
      case 'add-clip':
        return addClip(timeline, edit, ids);
      case 'move-clips':
        return moveClips(timeline, edit);
      case 'trim-clip':
        return trimSelection(timeline, edit.clipId, edit.frames);
      case 'split-clips':
        return splitSelection(timeline, edit.clipIds, edit.frame, ids);
      case 'delete-clips': {
        const selected = selectedWithLinks(timeline, edit.clipIds);
        return selected && replaceClips(timeline, selected, []);
      }
      case 'detach-audio':
        return detachAudio(timeline, edit.clipId, edit.audioTrackId, ids);
      case 'reorder-track':
        return reorderTrack(timeline, edit.trackId, edit.index);
      case 'set-track-lock':
      case 'set-track-visibility':
      case 'set-track-mute':
        return setTrackFlag(timeline, edit);
    }
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
