import { describe, expect, it } from 'vitest';
import { createDocument } from '../document/ops';
import type { Document } from '../document/types';
import { convertTicks } from './time';
import {
  selectPresentationFrame,
  selectTimelineFrame,
  sourceTickAtTimelineFrame,
  type ClipId,
  type MediaId,
  type TimedClip,
  type TimedMediaStream,
} from './timeline';

const THIRTY_FPS = { numerator: 1, denominator: 30 };
const SIXTY_FPS = { numerator: 1, denominator: 60 };
const MILLISECONDS = { numerator: 1, denominator: 1000 };

describe('the optional document timeline', () => {
  it('allows an ordinary empty still document and an enabled empty timeline', () => {
    const still = createDocument({ id: 'project', name: 'New', width: 1920, height: 1080 });
    expect(still).not.toHaveProperty('timeline');
    expect(still.layers).toEqual([]);

    const enabled: Document = {
      ...still,
      timeline: { frameTimeBase: THIRTY_FPS, sources: [], tracks: [] },
    };
    expect(enabled.timeline?.tracks).toEqual([]);
    expect(enabled.timeline?.sources).toEqual([]);
    expect(enabled.layers).toBe(still.layers);
    expect(enabled.id).toBe(still.id);
  });
});

const clip = {
  id: 'clip' as ClipId,
  kind: 'video',
  sourceId: 'source' as MediaId,
  frames: { startFrame: 0, endFrame: 30 },
  sourceStart: { numerator: 0, denominator: 1 },
} satisfies TimedClip;

describe('selectPresentationFrame', () => {
  const frames = [
    { startTick: -12, endTick: 0, index: 0 },
    { startTick: 0, endTick: 4, index: 1 },
    { startTick: 7, endTick: 16, index: 2 },
  ];

  it('selects half-open intervals exactly and leaves gaps empty', () => {
    const selectTick = (numerator: number, denominator = 1) =>
      selectPresentationFrame(frames, { numerator, denominator });

    expect(selectPresentationFrame([], { numerator: 0, denominator: 1 })).toBeNull();
    expect(selectTick(-13)).toBeNull();
    expect(selectTick(-12)).toBe(frames[0]);
    expect(selectTick(-1, 2)).toBe(frames[0]);
    expect(selectTick(0)).toBe(frames[1]);
    expect(selectTick(7, 2)).toBe(frames[1]);
    expect(selectTick(4)).toBeNull();
    expect(selectTick(13, 2)).toBeNull();
    expect(selectTick(7)).toBe(frames[2]);
    expect(selectTick(16)).toBeNull();
  });
});

describe('timeline frame sampling', () => {
  it('samples every second 60 fps frame on a 30 fps timeline for the same one-second duration', () => {
    const stream: TimedMediaStream = {
      timeBase: SIXTY_FPS,
      extent: Object.freeze({ startTick: 0, endTick: 60 }),
    };
    const frames = Array.from({ length: 60 }, (_, index) => ({
      startTick: index,
      endTick: index + 1,
    }));
    const sampled = Array.from({ length: 30 }, (_, frame) =>
      selectTimelineFrame(frame, THIRTY_FPS, clip, stream, frames),
    );
    expect(sampled).toEqual(frames.filter((_, index) => index % 2 === 0));
    expect(selectTimelineFrame(-1, THIRTY_FPS, clip, stream, frames)).toBeNull();
    expect(selectTimelineFrame(30, THIRTY_FPS, clip, stream, frames)).toBeNull();
    expect(convertTicks(clip.frames.endFrame, THIRTY_FPS, stream.timeBase)).toEqual({
      numerator: stream.extent.endTick,
      denominator: 1,
    });
  });

  it('samples the original VFR intervals identically in sequential and random access', () => {
    const timeBase = { numerator: 1001, denominator: 30_000 };
    const vfrClip: TimedClip = { ...clip, frames: { startFrame: 3, endFrame: 9 } };
    const stream: TimedMediaStream = {
      timeBase: MILLISECONDS,
      extent: Object.freeze({ startTick: 0, endTick: 168 }),
    };
    const frames = Object.freeze([
      Object.freeze({ startTick: 0, endTick: 34 }),
      Object.freeze({ startTick: 34, endTick: 65 }),
      Object.freeze({ startTick: 90, endTick: 110 }),
      Object.freeze({ startTick: 110, endTick: 168 }),
    ]);
    const sample = (frame: number) => selectTimelineFrame(frame, timeBase, vfrClip, stream, frames);
    expect([3, 4, 5, 6, 7, 8].map(sample)).toEqual([
      frames[0],
      frames[0],
      null,
      frames[2],
      frames[3],
      frames[3],
    ]);
    expect([8, 3, 5, 4, 7, 5, 6].map(sample)).toEqual([
      frames[3],
      frames[0],
      null,
      frames[0],
      frames[3],
      null,
      frames[2],
    ]);
    expect(sample(2)).toBeNull();
    expect(sample(9)).toBeNull();
    expect(stream.extent).toEqual({ startTick: 0, endTick: 168 });
  });

  it('keeps a fractional trim origin and clips sampling to the source extent', () => {
    const frames = [
      { startTick: -1, endTick: 0 },
      { startTick: 0, endTick: 1 },
    ];
    const stream: TimedMediaStream = {
      timeBase: MILLISECONDS,
      extent: { startTick: 0, endTick: 1 },
    };
    const trimmed: TimedClip = {
      ...clip,
      frames: { startFrame: 6, endFrame: 12 },
      sourceStart: { numerator: -1, denominator: 2 },
    };
    const halfMillisecond = { numerator: 1, denominator: 2000 };
    expect(sourceTickAtTimelineFrame(6, halfMillisecond, trimmed, stream)).toBeNull();
    expect(sourceTickAtTimelineFrame(7, halfMillisecond, trimmed, stream)).toEqual({
      numerator: 0,
      denominator: 1,
    });
    expect(sourceTickAtTimelineFrame(8, halfMillisecond, trimmed, stream)).toEqual({
      numerator: 1,
      denominator: 2,
    });
    expect(selectTimelineFrame(8, halfMillisecond, trimmed, stream, frames)).toBe(frames[1]);
    expect(selectTimelineFrame(9, halfMillisecond, trimmed, stream, frames)).toBeNull();
    expect(() => selectTimelineFrame(8.5, halfMillisecond, trimmed, stream, frames)).toThrow(
      RangeError,
    );
  });
});
