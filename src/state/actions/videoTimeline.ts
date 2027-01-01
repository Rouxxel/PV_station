import { createId } from '../../core/document/ops';
import { applyTimelineEdit, type TimelineEdit } from '../../core/video/clipEdits';
import type { ClipId, TrackId } from '../../core/video/timeline';
import { getAppStore, type AppStore } from '../store';
import { commit } from './history';

const labels: Record<TimelineEdit['type'], string> = {
  'add-track': 'Add Track',
  'add-clip': 'Add Clip',
  'move-clips': 'Move Clips',
  'trim-clip': 'Trim Clip',
  'split-clips': 'Split Clips',
  'delete-clips': 'Delete Clips',
  'detach-audio': 'Detach Audio',
  'reorder-track': 'Reorder Track',
  'set-track-lock': 'Set Track Lock',
  'set-track-visibility': 'Set Track Visibility',
  'set-track-mute': 'Set Track Mute',
};

/** Apply one timeline operation to the active document's shared undo history. */
export function editVideoTimeline(edit: TimelineEdit, store: AppStore = getAppStore()): boolean {
  const { documents, activeDocumentId } = store.getState();
  const before = activeDocumentId === null ? undefined : documents[activeDocumentId]?.doc.timeline;
  if (!before) return false;
  const after = applyTimelineEdit(before, edit, {
    clip: () => createId() as ClipId,
    track: () => createId() as TrackId,
  });
  if (!after) return false;

  return commit(
    {
      label: labels[edit.type],
      bytes: 0,
      apply: (doc) =>
        doc.timeline ? { ...doc, timeline: { ...doc.timeline, tracks: after.tracks } } : doc,
      revert: (doc) =>
        doc.timeline ? { ...doc, timeline: { ...doc.timeline, tracks: before.tracks } } : doc,
    },
    store,
  );
}
