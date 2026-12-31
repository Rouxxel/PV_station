import { describe, expect, it } from 'vitest';
import {
  quickCutSource,
  quickCutTrack,
  sourceFrameCount,
  sourceFrameRange,
  splitQuickCut,
  startQuickCut,
  trimQuickCut,
  type QuickCutSource,
} from './quickCut';
import type { ClipId, MediaId, Timeline, TrackId } from './timeline';

const id = 'clip' as ClipId;
const rightId = 'right' as ClipId;
const source: QuickCutSource = {
  id: 'source' as MediaId,
  path: 'clip.mp4',
  kind: 'video',
  video: {
    timeBase: { numerator: 1, denominator: 1000 },
    extent: { startTick: -20, endTick: 990 },
  },
  audio: {
    timeBase: { numerator: 1, denominator: 48_000 },
    extent: { startTick: 0, endTick: 48_000 },
  },
};
const empty: Timeline = {
  frameTimeBase: { numerator: 1, denominator: 30 },
  sources: [source],
  tracks: [],
};

function initial() {
  return startQuickCut(empty, source, 'track' as TrackId, id)!;
}

describe('one-track quick cuts', () => {
  it('uses integer project frames and retains the same linked media source', () => {
    const timeline = initial();
    expect(sourceFrameCount(source, empty.frameTimeBase)).toBe(31);
    expect(quickCutSource(timeline)).toBe(source);
    expect(quickCutTrack(timeline)?.clips[0]).toEqual({
      id,
      sourceId: source.id,
      kind: 'video',
      frames: { startFrame: 0, endFrame: 31 },
      sourceStart: { numerator: -20, denominator: 1 },
    });
    expect(startQuickCut(timeline, source, 'track' as TrackId, id)).toBeUndefined();
  });

  it('leaves source timestamps and surviving project positions intact across a split', () => {
    const timeline = initial();
    const split = splitQuickCut(timeline, id, 1, rightId)!;
    const [left, right] = quickCutTrack(split)!.clips;
    expect(left!.frames).toEqual({ startFrame: 0, endFrame: 1 });
    expect(right!.frames).toEqual({ startFrame: 1, endFrame: 31 });
    expect(right!.sourceStart).toEqual({ numerator: 40, denominator: 3 });
    expect(sourceFrameRange(right!, source, split.frameTimeBase)).toEqual({
      startFrame: 1,
      endFrame: 31,
    });
    expect(right!.sourceId).toBe(left!.sourceId);
    expect(splitQuickCut(timeline, id, 0, rightId)).toBeUndefined();
    expect(splitQuickCut(timeline, id, 31, rightId)).toBeUndefined();
    expect(splitQuickCut(timeline, id, 1, id)).toBeUndefined();
  });

  it('trims and extends within the original source without moving another clip', () => {
    const split = splitQuickCut(initial(), id, 8, rightId)!;
    const trimmed = trimQuickCut(split, rightId, { startFrame: 10, endFrame: 28 })!;
    const [left, right] = quickCutTrack(trimmed)!.clips;
    expect(left).toBe(quickCutTrack(split)!.clips[0]);
    expect(right!.frames).toEqual({ startFrame: 10, endFrame: 28 });
    expect(right!.sourceStart).toEqual({ numerator: 940, denominator: 3 });
    expect(trimQuickCut(trimmed, rightId, { startFrame: 7, endFrame: 28 })).toBeUndefined();
    expect(trimQuickCut(trimmed, rightId, { startFrame: 10, endFrame: 32 })).toBeUndefined();
    expect(trimQuickCut(trimmed, rightId, { startFrame: 12, endFrame: 12 })).toBeUndefined();
    expect(trimQuickCut(trimmed, rightId, { startFrame: 10, endFrame: 28 })).toBeUndefined();
    expect(trimQuickCut(trimmed, rightId, { startFrame: 8, endFrame: 31 })).toEqual(split);
    expect(trimmed.sources).toBe(empty.sources);
  });
});
