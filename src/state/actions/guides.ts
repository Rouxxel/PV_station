// Guides on the active document (PRD §2.7): create, move, delete, clear and lock. Every change is
// one undoable history step that marks the document dirty, because guides are saved in `.pvs`.
// Showing guides and snapping are UI toggles (`ui.ts`); the snapping engine is
// `core/geometry/snapping.ts`.

import { addGuide, moveGuide, removeGuide } from '../../core/document/ops';
import type { Document, Guide } from '../../core/document/types';
import { getAppStore, type AppState, type AppStore } from '../store';
import { commit } from './history';

/** New Guide accepts positions in this range (document px), beyond any document edge. */
export const MAX_GUIDE_POSITION = 32768;

function activeDoc(state: AppState): Document | null {
  const id = state.activeDocumentId;
  return id === null ? null : (state.documents[id]?.doc ?? null);
}

/** Whether a document is open, so guides can be created (View > New Guide…, ruler drags). */
export function canCreateGuide(state: AppState): boolean {
  return activeDoc(state) !== null;
}

/** Whether the active document has guides (View > Clear Guides). */
export function hasGuides(state: AppState): boolean {
  return (activeDoc(state)?.guides.length ?? 0) > 0;
}

/** Whether the active document's guides are locked (View > Lock Guides). */
export function guidesLocked(state: AppState): boolean {
  return activeDoc(state)?.guidesLocked ?? false;
}

/** Whether existing guides can be dragged: shown, not locked, and there is a document. */
export function canDragGuides(state: AppState): boolean {
  const doc = activeDoc(state);
  return doc !== null && state.ui.guidesVisible && !doc.guidesLocked;
}

function validPosition(position: number): boolean {
  return Number.isFinite(position) && Math.abs(position) <= MAX_GUIDE_POSITION;
}

/**
 * Adds a guide to the active document (undo label `New Guide`). Returns the new guide's id, or
 * null when no document is open or the position is not a finite number in range.
 */
export function createGuide(
  axis: Guide['axis'],
  position: number,
  store: AppStore = getAppStore(),
): string | null {
  const doc = activeDoc(store.getState());
  if (!doc || !validPosition(position)) return null;
  const id = addGuide(doc, axis, position).guides.at(-1)!.id;
  const ok = commit(
    {
      label: 'New Guide',
      bytes: 0,
      apply: (current) => addGuide(current, axis, position, id),
      revert: (current) => removeGuide(current, id),
    },
    store,
  );
  return ok ? id : null;
}

/**
 * Moves guide `id` to `position` (undo label `Move Guide`). Refused (false) while guides are
 * locked, for an unknown guide, an invalid position, or when the position does not change.
 */
export function moveGuideTo(
  id: string,
  position: number,
  store: AppStore = getAppStore(),
): boolean {
  const doc = activeDoc(store.getState());
  if (!doc || doc.guidesLocked || !validPosition(position)) return false;
  const guide = doc.guides.find((g) => g.id === id);
  if (!guide || guide.position === position) return false;
  const from = guide.position;
  return commit(
    {
      label: 'Move Guide',
      bytes: 0,
      apply: (current) => moveGuide(current, id, position),
      revert: (current) => moveGuide(current, id, from),
    },
    store,
  );
}

function insertGuide(doc: Document, guide: Guide, index: number): Document {
  const guides = doc.guides.slice();
  guides.splice(Math.min(index, guides.length), 0, guide);
  return { ...doc, guides };
}

/**
 * Deletes guide `id` (undo label `Delete Guide`; undo puts it back in its place). Refused while
 * guides are locked or when the guide does not exist.
 */
export function deleteGuide(id: string, store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store.getState());
  if (!doc || doc.guidesLocked) return false;
  const index = doc.guides.findIndex((g) => g.id === id);
  if (index < 0) return false;
  const guide = doc.guides[index]!;
  return commit(
    {
      label: 'Delete Guide',
      bytes: 0,
      apply: (current) => removeGuide(current, id),
      revert: (current) => insertGuide(current, guide, index),
    },
    store,
  );
}

/** View > Clear Guides: removes every guide, locked or not (undo label `Clear Guides`). */
export function clearGuides(store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store.getState());
  if (!doc || doc.guides.length === 0) return false;
  const previous = doc.guides;
  return commit(
    {
      label: 'Clear Guides',
      bytes: 0,
      apply: (current) => ({ ...current, guides: [] }),
      revert: (current) => ({ ...current, guides: previous }),
    },
    store,
  );
}

/** View > Lock Guides: locks or unlocks the active document's guides (saved, so undoable). */
export function setGuidesLocked(locked: boolean, store: AppStore = getAppStore()): boolean {
  const doc = activeDoc(store.getState());
  if (!doc || doc.guidesLocked === locked) return false;
  return commit(
    {
      label: locked ? 'Lock Guides' : 'Unlock Guides',
      bytes: 0,
      apply: (current) => ({ ...current, guidesLocked: locked }),
      revert: (current) => ({ ...current, guidesLocked: !locked }),
    },
    store,
  );
}

export function toggleGuidesLocked(store: AppStore = getAppStore()): boolean {
  return setGuidesLocked(!guidesLocked(store.getState()), store);
}
