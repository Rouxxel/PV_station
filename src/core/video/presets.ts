import type { Timeline } from './timeline';

export interface VideoPreset {
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: '16:9' | '9:16' | '1:1';
}

export const DEFAULT_VIDEO_PRESET = { width: 1920, height: 1080, aspectRatio: '16:9' } as const;

export const VIDEO_PRESETS: readonly VideoPreset[] = [
  DEFAULT_VIDEO_PRESET,
  { width: 3840, height: 2160, aspectRatio: '16:9' },
  { width: 1080, height: 1920, aspectRatio: '9:16' },
  { width: 2160, height: 3840, aspectRatio: '9:16' },
  { width: 1080, height: 1080, aspectRatio: '1:1' },
  { width: 2160, height: 2160, aspectRatio: '1:1' },
];

export const VIDEO_FRAME_RATE = 30;

export function createEmptyTimeline(): Timeline {
  return {
    frameTimeBase: { numerator: 1, denominator: VIDEO_FRAME_RATE },
    sources: [],
    tracks: [],
  };
}
