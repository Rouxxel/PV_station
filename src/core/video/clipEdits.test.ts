import { describe, expect, it } from 'vitest';
import { applyTimelineEdit, type TimelineEdit } from './clipEdits';
import { quickCutTrack, startQuickCut, trimQuickCut } from './quickCut';
import {
  sourceTickAtTimelineFrame,
  type ClipId,
  type MediaId,
  type MediaSource,
  type Timeline,
  type TimedClip,
  type TrackId,
} from './timeline';

const videoId = 'source-video' as MediaId;
const stillId = 'source-still' as MediaId;
const audioId = 'source-audio' as MediaId;
const visual = 'visual' as TrackId;
const sound = 'sound' as TrackId;
const overlay = 'overlay' as TrackId;
const fixtureVideo = {
  id: videoId,
  kind: 'video',
  path: '/fixtures/linked.mp4',
  video: {
    timeBase: { numerator: 1, denominator: 1_000 },
    extent: { startTick: 100, endTick: 2_100 },
  },
  audio: {
    timeBase: { numerator: 1, denominator: 48_000 },
    extent: { startTick: 6_000, endTick: 90_000 },
  },
} as const satisfies MediaSource;

function fixture(): Timeline {
  return {
    frameTimeBase: { numerator: 1, denominator: 30 },
    sources: [
      fixtureVideo,
      { id: stillId, kind: 'still', path: '/fixtures/still.png' },
      { id: audioId, kind: 'audio', path: '/fixtures/song.wav', audio: fixtureVideo.audio },
    ],
    tracks: [
      { id: visual, kind: 'video', clips: [] },
      { id: sound, kind: 'audio', clips: [] },
      { id: overlay, kind: 'video', clips: [] },
    ],
  };
}

function makeEditor() {
  let clip = 0;
  let track = 0;
  const ids = {
    clip: () => `clip-${++clip}` as ClipId,
    track: () => `track-${++track}` as TrackId,
  };
  return (timeline: Timeline, edit: TimelineEdit) => applyTimelineEdit(timeline, edit, ids);
}

function clipOn(timeline: Timeline, trackId: TrackId, index = 0) {
  const clip = timeline.tracks.find(({ id }) => id === trackId)?.clips[index];
  if (!clip) throw new Error('Expected a clip on this track');
  return clip;
}

function linkedOn(timeline: Timeline, trackId: TrackId, index = 0): TimedClip {
  const clip = clipOn(timeline, trackId, index);
  if (clip.kind === 'still') throw new Error('Expected a timed clip');
  return clip;
}

describe('multitrack editing', () => {
  it('adds default-linked audio on the same timeline interval using the source clocks', () => {
    const edit = makeEditor();
    const timeline = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 15,
    })!;
    const video = linkedOn(timeline, visual);
    const audio = linkedOn(timeline, sound);
    expect(video).toMatchObject({ linkedClipId: audio.id, embeddedAudio: 'separate' });
    expect(audio).toMatchObject({
      linkedClipId: video.id,
      frames: { startFrame: 15, endFrame: 75 },
      sourceStart: { numerator: 4_800, denominator: 1 },
    });
    expect(video.frames).toEqual(audio.frames);
    expect(
      sourceTickAtTimelineFrame(15, timeline.frameTimeBase, audio, fixtureVideo.audio),
    ).toBeNull();
    expect(
      sourceTickAtTimelineFrame(16, timeline.frameTimeBase, audio, fixtureVideo.audio),
    ).toEqual({
      numerator: 6_400,
      denominator: 1,
    });
    expect(
      edit(timeline, { type: 'add-clip', sourceId: audioId, trackId: visual, frame: 100 }),
    ).toBeUndefined();
    expect(
      edit(timeline, { type: 'add-clip', sourceId: stillId, trackId: sound, frame: 100 }),
    ).toBeUndefined();
  });

  it('creates an audio track only when there is no compatible free track', () => {
    const edit = makeEditor();
    const initial = edit(fixture(), {
      type: 'add-clip',
      sourceId: audioId,
      trackId: sound,
      frame: 0,
    })!;
    expect(
      edit(initial, {
        type: 'add-clip',
        sourceId: videoId,
        trackId: visual,
        audioTrackId: sound,
        frame: 0,
      }),
    ).toBeUndefined();
    const timeline = edit(initial, {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 0,
    })!;
    expect(timeline.tracks).toHaveLength(initial.tracks.length + 1);
    expect(timeline.tracks.at(-1)).toMatchObject({ kind: 'audio', clips: [{ sourceId: videoId }] });
    expect(clipOn(timeline, sound)).toBe(clipOn(initial, sound));
  });

  it('trims and moves both partners without shifting a neighboring clip', () => {
    const edit = makeEditor();
    const withVideo = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 15,
    })!;
    const timeline = edit(withVideo, {
      type: 'add-clip',
      sourceId: stillId,
      trackId: visual,
      frame: 90,
    })!;
    const id = clipOn(timeline, sound).id;
    const trimmed = edit(timeline, {
      type: 'trim-clip',
      clipId: id,
      frames: { startFrame: 16, endFrame: 70 },
    })!;
    const video = linkedOn(trimmed, visual);
    const audio = linkedOn(trimmed, sound);
    expect(video.frames).toEqual({ startFrame: 16, endFrame: 70 });
    expect(video.sourceStart).toEqual({ numerator: 400, denominator: 3 });
    expect(audio.frames).toEqual(video.frames);
    expect(audio.sourceStart).toEqual({ numerator: 6_400, denominator: 1 });
    const moved = edit(trimmed, { type: 'move-clips', clipIds: [id, video.id], offset: -10 })!;
    expect(clipOn(moved, visual).frames).toEqual({ startFrame: 6, endFrame: 60 });
    expect(linkedOn(moved, sound)).toMatchObject({
      frames: { startFrame: 6, endFrame: 60 },
      sourceStart: audio.sourceStart,
    });
    expect(clipOn(moved, visual, 1)).toBe(clipOn(timeline, visual, 1));
    const deleted = edit(moved, { type: 'delete-clips', clipIds: [video.id] })!;
    expect(deleted.tracks.find(({ id }) => id === sound)?.clips).toEqual([]);
    expect(clipOn(deleted, visual)).toBe(clipOn(timeline, visual, 1));
  });

  it('splits only selected clips spanning the playhead and keeps both new pairs reciprocal', () => {
    const edit = makeEditor();
    const withVideo = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 0,
    })!;
    const timeline = edit(withVideo, {
      type: 'add-clip',
      sourceId: stillId,
      trackId: overlay,
      frame: 0,
    })!;
    const original = clipOn(timeline, visual);
    const split = edit(timeline, { type: 'split-clips', clipIds: [original.id], frame: 20 })!;
    const left = linkedOn(split, visual);
    const right = linkedOn(split, visual, 1);
    const leftSound = linkedOn(split, sound);
    const rightSound = linkedOn(split, sound, 1);
    expect(left.frames).toEqual({ startFrame: 0, endFrame: 20 });
    expect(right.frames).toEqual({ startFrame: 20, endFrame: 60 });
    expect(right.sourceStart).toEqual({ numerator: 2_300, denominator: 3 });
    expect(rightSound.sourceStart).toEqual({ numerator: 36_800, denominator: 1 });
    expect([left.linkedClipId, leftSound.linkedClipId]).toEqual([leftSound.id, left.id]);
    expect([right.linkedClipId, rightSound.linkedClipId]).toEqual([rightSound.id, right.id]);
    expect(clipOn(split, overlay)).toBe(clipOn(timeline, overlay));
    expect(
      edit(split, { type: 'split-clips', clipIds: [left.id, right.id], frame: 20 }),
    ).toBeUndefined();
  });

  it('rejects linked operations atomically when a partner track is locked', () => {
    const edit = makeEditor();
    const timeline = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 0,
    })!;
    const locked = edit(timeline, { type: 'set-track-lock', trackId: sound, locked: true })!;
    const clipId = clipOn(locked, visual).id;
    const snapshot = structuredClone(locked);
    const rejected: TimelineEdit[] = [
      { type: 'move-clips', clipIds: [clipId], offset: 10 },
      { type: 'trim-clip', clipId, frames: { startFrame: 5, endFrame: 55 } },
      { type: 'split-clips', clipIds: [clipId], frame: 5 },
      { type: 'delete-clips', clipIds: [clipId] },
      { type: 'detach-audio', clipId },
      { type: 'reorder-track', trackId: visual, index: 2 },
    ];
    for (const operation of rejected) expect(edit(locked, operation)).toBeUndefined();
    expect(locked).toEqual(snapshot);
    expect(
      edit(locked, { type: 'set-track-mute', trackId: sound, muted: true })?.tracks[1],
    ).toMatchObject({
      locked: true,
      muted: true,
    });
    const lockedVideo = edit(locked, { type: 'set-track-lock', trackId: visual, locked: true })!;
    expect(
      edit(lockedVideo, { type: 'set-track-visibility', trackId: visual, visible: false })
        ?.tracks[0],
    ).toMatchObject({
      locked: true,
      visible: false,
    });
    expect(
      edit(lockedVideo, { type: 'set-track-mute', trackId: visual, muted: true }),
    ).toBeUndefined();
  });

  it('rejects collisions on either affected track and supports a typed move to another track', () => {
    const edit = makeEditor();
    const withVideo = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 0,
    })!;
    const timeline = edit(withVideo, {
      type: 'add-clip',
      sourceId: audioId,
      trackId: sound,
      frame: 80,
    })!;
    const clipId = clipOn(timeline, visual).id;
    expect(edit(timeline, { type: 'move-clips', clipIds: [clipId], offset: 25 })).toBeUndefined();
    expect(
      edit(timeline, {
        type: 'move-clips',
        clipIds: [clipId],
        offset: 0,
        destination: { clipId, trackId: sound },
      }),
    ).toBeUndefined();
    const moved = edit(timeline, {
      type: 'move-clips',
      clipIds: [clipId],
      offset: 10,
      destination: { clipId, trackId: overlay },
    })!;
    expect(moved.tracks.find(({ id }) => id === visual)?.clips).toEqual([]);
    expect(clipOn(moved, overlay).frames).toEqual({ startFrame: 10, endFrame: 70 });
    expect(clipOn(moved, sound).frames).toEqual({ startFrame: 10, endFrame: 70 });
    expect(clipOn(moved, sound, 1)).toBe(clipOn(timeline, sound, 1));
  });

  it('adds a five-second still, reorders tracks, and allows independent edits after detach', () => {
    const edit = makeEditor();
    const initial = edit(fixture(), {
      type: 'add-clip',
      sourceId: videoId,
      trackId: visual,
      frame: 0,
    })!;
    const timeline = edit(initial, {
      type: 'add-clip',
      sourceId: stillId,
      trackId: overlay,
      frame: 17,
    })!;
    expect(clipOn(timeline, overlay).frames).toEqual({ startFrame: 17, endFrame: 167 });
    const reordered = edit(timeline, { type: 'reorder-track', trackId: overlay, index: 0 })!;
    expect(reordered.tracks.map(({ id }) => id)).toEqual([overlay, visual, sound]);
    const id = linkedOn(reordered, sound).id;
    const detached = edit(reordered, { type: 'detach-audio', clipId: id })!;
    expect(linkedOn(detached, visual).linkedClipId).toBeUndefined();
    expect(linkedOn(detached, sound).linkedClipId).toBeUndefined();
    const moved = edit(detached, { type: 'move-clips', clipIds: [id], offset: 2 })!;
    expect(clipOn(moved, visual).frames).toEqual({ startFrame: 0, endFrame: 60 });
    expect(clipOn(moved, sound).frames).toEqual({ startFrame: 2, endFrame: 62 });
  });

  it('detaches a legacy quick cut while converting its fractional origin between clocks', () => {
    const edit = makeEditor();
    const initial = { ...fixture(), tracks: [] };
    const started = startQuickCut(initial, fixtureVideo, visual, 'old' as ClipId)!;
    const id = clipOn(started, visual).id;
    const timeline = trimQuickCut(started, id, { startFrame: 1, endFrame: 58 })!;
    expect(quickCutTrack(timeline)).toBeDefined();
    expect(linkedOn(timeline, visual).sourceStart).toEqual({ numerator: 400, denominator: 3 });
    const detached = edit(timeline, { type: 'detach-audio', clipId: id })!;
    const audioTrack = detached.tracks.find(({ kind }) => kind === 'audio')!;
    const audio = linkedOn(detached, audioTrack.id);
    expect(audio.sourceStart).toEqual({ numerator: 6_400, denominator: 1 });
    expect(audio.frames).toEqual({ startFrame: 1, endFrame: 58 });
    expect(audio.linkedClipId).toBeUndefined();
    expect(edit(detached, { type: 'detach-audio', clipId: id })).toBeUndefined();
  });
});
