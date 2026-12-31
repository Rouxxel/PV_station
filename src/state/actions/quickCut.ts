import { createId } from '../../core/document/ops';
import { splitQuickCut, startQuickCut, trimQuickCut } from '../../core/video/quickCut';
import type { ClipId, FrameInterval, MediaId, Timeline, TrackId } from '../../core/video/timeline';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

function edit(
  label: string,
  change: (timeline: Timeline) => Timeline | undefined,
  store: AppStore,
): boolean {
  const state = store.getState();
  const before = state.documents[state.activeDocumentId ?? '']?.doc.timeline;
  if (!before) return false;
  const after = change(before);
  if (!after) return false;
  return commit(
    {
      label,
      bytes: 0,
      apply: (doc) =>
        doc.timeline ? { ...doc, timeline: { ...doc.timeline, tracks: after.tracks } } : doc,
      revert: (doc) =>
        doc.timeline ? { ...doc, timeline: { ...doc.timeline, tracks: before.tracks } } : doc,
    },
    store,
  );
}

export function addQuickCutSource(id: MediaId, store: AppStore = getAppStore()): boolean {
  return edit(
    'Add Clip',
    (timeline) => {
      const source = timeline.sources.find((item) => item.id === id);
      return source?.kind === 'video'
        ? startQuickCut(timeline, source, createId() as TrackId, createId() as ClipId)
        : undefined;
    },
    store,
  );
}

export function editQuickCutTrim(
  id: ClipId,
  range: FrameInterval,
  store: AppStore = getAppStore(),
): boolean {
  return edit('Trim Clip', (timeline) => trimQuickCut(timeline, id, range), store);
}

export function editQuickCutSplit(
  id: ClipId,
  frame: number,
  store: AppStore = getAppStore(),
): boolean {
  return edit(
    'Split Clip',
    (timeline) => splitQuickCut(timeline, id, frame, createId() as ClipId),
    store,
  );
}
