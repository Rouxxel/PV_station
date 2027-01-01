import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaId, MediaSource } from '../../core/video/timeline';
import { chooseMediaSource } from '../../io/videoMedia';
import { createAppStore } from '../store';
import { newVideoDocument } from './documents';
import { redo, undo } from './history';
import { addQuickCutSource, editQuickCutSplit, editQuickCutTrim } from './quickCut';
import { editMediaSource } from './videoMedia';
import { editVideoTimeline } from './videoTimeline';

vi.mock('../../io/videoMedia', async (original) => ({
  ...(await original<typeof import('../../io/videoMedia')>()),
  chooseMediaSource: vi.fn(),
}));

const source = {
  id: 'embedded' as MediaId,
  kind: 'video',
  path: '/fixtures/video.mp4',
  video: {
    timeBase: { numerator: 1, denominator: 10_000_000 },
    extent: { startTick: 0, endTick: 20_000_000 },
  },
  audio: {
    timeBase: { numerator: 1, denominator: 10_000_000 },
    extent: { startTick: 2_000_000, endTick: 19_000_000 },
  },
} as const satisfies MediaSource;

function project(sources: readonly MediaSource[] = [source]) {
  const store = createAppStore({ storage: null });
  const id = newVideoDocument({ width: 16, height: 9, aspectRatio: '16:9' }, 'Timeline', store);
  const entry = () => store.getState().documents[id]!;
  const current = entry();
  store.setState({
    documents: {
      [id]: {
        ...current,
        doc: { ...current.doc, timeline: { ...current.doc.timeline!, sources } },
      },
    },
  });
  return { store, entry, timeline: () => entry().doc.timeline! };
}

afterEach(() => {
  vi.mocked(chooseMediaSource).mockReset();
});

describe('video timeline history', () => {
  it('commits one history entry for a linked edit and restores the complete edit on redo', () => {
    const { store, entry, timeline } = project();
    expect(editVideoTimeline({ type: 'add-track', kind: 'video' }, store)).toBe(true);
    const trackId = timeline().tracks[0]!.id;
    const previousCount = entry().history.undoCount;
    expect(
      editVideoTimeline({ type: 'add-clip', sourceId: source.id, trackId, frame: 0 }, store),
    ).toBe(true);
    expect(entry().history.undoCount).toBe(previousCount + 1);
    expect(timeline().tracks.map(({ clips }) => clips.length)).toEqual([1, 1]);
    const beforeSplit = timeline().tracks;
    const clipId = beforeSplit[0]!.clips[0]!.id;
    expect(editVideoTimeline({ type: 'split-clips', clipIds: [clipId], frame: 16 }, store)).toBe(
      true,
    );
    const afterSplit = timeline().tracks;
    expect(afterSplit.map(({ clips }) => clips.length)).toEqual([2, 2]);
    expect(entry().history.undoCount).toBe(previousCount + 2);
    expect(undo(store)).toBe(true);
    expect(timeline().tracks).toBe(beforeSplit);
    expect(redo(store)).toBe(true);
    expect(timeline().tracks).toBe(afterSplit);
  });

  it('keeps history and document references unchanged after a rejected linked edit', () => {
    const { store, entry, timeline } = project();
    editVideoTimeline({ type: 'add-track', kind: 'video' }, store);
    editVideoTimeline(
      { type: 'add-clip', sourceId: source.id, trackId: timeline().tracks[0]!.id, frame: 0 },
      store,
    );
    editVideoTimeline(
      { type: 'set-track-lock', trackId: timeline().tracks[1]!.id, locked: true },
      store,
    );
    const before = entry();
    const steps = before.history.undoCount;
    expect(
      editVideoTimeline(
        { type: 'delete-clips', clipIds: [timeline().tracks[0]!.clips[0]!.id] },
        store,
      ),
    ).toBe(false);
    expect(entry()).toBe(before);
    expect(entry().history.undoCount).toBe(steps);
  });

  it('does not let the legacy quick-cut shortcuts edit a locked track', () => {
    const { store, entry, timeline } = project();
    expect(addQuickCutSource(source.id, store)).toBe(true);
    const { id: trackId, clips } = timeline().tracks[0]!;
    const id = clips[0]!.id;
    expect(editVideoTimeline({ type: 'set-track-lock', trackId, locked: true }, store)).toBe(true);
    const locked = entry();
    const steps = locked.history.undoCount;
    expect(editQuickCutTrim(id, { startFrame: 2, endFrame: 20 }, store)).toBe(false);
    expect(editQuickCutSplit(id, 30, store)).toBe(false);
    expect(entry()).toBe(locked);
    expect(entry().history.undoCount).toBe(steps);
    expect(undo(store)).toBe(true);
    expect(editQuickCutSplit(id, 30, store)).toBe(true);
  });

  it('relinks a video with shorter embedded audio without shifting linked clips', async () => {
    const { store, timeline } = project();
    editVideoTimeline({ type: 'add-track', kind: 'video' }, store);
    editVideoTimeline(
      { type: 'add-clip', sourceId: source.id, trackId: timeline().tracks[0]!.id, frame: 0 },
      store,
    );
    const tracks = timeline().tracks;
    const replacement = { ...source, path: '/fixtures/relinked.mp4' };
    vi.mocked(chooseMediaSource).mockResolvedValueOnce(replacement);
    await expect(editMediaSource(source.id, undefined, store)).resolves.toBe(true);
    expect(timeline().sources).toEqual([replacement]);
    expect(timeline().tracks).toBe(tracks);
    vi.mocked(chooseMediaSource).mockResolvedValueOnce({
      ...replacement,
      audio: { ...source.audio, extent: { startTick: 3_000_000, endTick: 19_000_000 } },
    });
    await expect(editMediaSource(source.id, undefined, store)).rejects.toThrow(
      'cover the existing edits',
    );
  });

  it('still rejects a standalone audio relink that removes sampled frames', async () => {
    const wav = {
      id: 'wav' as MediaId,
      path: '/fixtures/old.wav',
      kind: 'audio',
      audio: source.audio,
    } as const;
    const { store, timeline } = project([wav]);
    editVideoTimeline({ type: 'add-track', kind: 'audio' }, store);
    editVideoTimeline(
      { type: 'add-clip', sourceId: wav.id, trackId: timeline().tracks[0]!.id, frame: 0 },
      store,
    );
    vi.mocked(chooseMediaSource).mockResolvedValueOnce({
      ...wav,
      path: '/fixtures/shorter.wav',
      audio: { ...source.audio, extent: { startTick: 3_000_000, endTick: 19_000_000 } },
    });
    await expect(editMediaSource(wav.id, undefined, store)).rejects.toThrow(
      'cover the existing edits',
    );
    expect(timeline().sources[0]).toBe(wav);
  });
});
