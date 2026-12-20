import { describe, expect, it } from 'vitest';
import { createDocument } from '../../core/document/ops';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import {
  canDragGuides,
  clearGuides,
  createGuide,
  deleteGuide,
  hasGuides,
  moveGuideTo,
  setGuidesLocked,
} from './guides';
import { redo, undo } from './history';
import { toggleGuidesVisible, toggleSnap } from './ui';

function setup(): AppStore {
  const store = createAppStore({ storage: null });
  const doc = createDocument({ name: 'T', width: 100, height: 80 });
  openLoadedDocument({ doc, buffers: new Map(), name: 'T', filePath: 'C:/t.pvs' }, store);
  return store;
}

function entry(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!;
}

const guides = (store: AppStore) => entry(store).doc.guides.map((g) => [g.axis, g.position]);

describe('guide actions', () => {
  it('creates, moves and deletes guides as undoable steps that mark the document dirty', () => {
    const store = setup();
    expect(entry(store).dirty).toBe(false);
    const id = createGuide('x', 40, store)!;
    expect(id).toBeTruthy();
    expect(guides(store)).toEqual([['x', 40]]);
    expect(entry(store).dirty).toBe(true);
    expect(entry(store).history.undoLabel).toBe('New Guide');

    createGuide('y', 10, store);
    expect(moveGuideTo(id, 55, store)).toBe(true);
    expect(moveGuideTo(id, 55, store)).toBe(false);
    expect(guides(store)).toEqual([
      ['x', 55],
      ['y', 10],
    ]);
    expect(deleteGuide(id, store)).toBe(true);
    expect(guides(store)).toEqual([['y', 10]]);

    undo(store);
    expect(guides(store)).toEqual([
      ['x', 55],
      ['y', 10],
    ]);
    undo(store);
    expect(guides(store)[0]).toEqual(['x', 40]);
    redo(store);
    redo(store);
    expect(guides(store)).toEqual([['y', 10]]);
  });

  it('refuses invalid positions and unknown guides', () => {
    const store = setup();
    expect(createGuide('x', Number.NaN, store)).toBeNull();
    expect(createGuide('x', 1e9, store)).toBeNull();
    expect(moveGuideTo('nope', 3, store)).toBe(false);
    expect(deleteGuide('nope', store)).toBe(false);
    expect(createGuide('x', 1, createAppStore({ storage: null }))).toBeNull();
  });

  it('locks guides against moving and deleting, but Clear Guides still clears', () => {
    const store = setup();
    const id = createGuide('y', 20, store)!;
    expect(canDragGuides(store.getState())).toBe(true);
    expect(setGuidesLocked(true, store)).toBe(true);
    expect(entry(store).history.undoLabel).toBe('Lock Guides');
    expect(canDragGuides(store.getState())).toBe(false);
    expect(moveGuideTo(id, 30, store)).toBe(false);
    expect(deleteGuide(id, store)).toBe(false);
    expect(clearGuides(store)).toBe(true);
    expect(hasGuides(store.getState())).toBe(false);
    expect(clearGuides(store)).toBe(false);
    undo(store);
    expect(guides(store)).toEqual([['y', 20]]);
    undo(store);
    expect(entry(store).doc.guidesLocked).toBe(false);
  });

  it('hidden guides cannot be dragged; Show Guides and Snap are UI toggles', () => {
    const store = setup();
    createGuide('x', 5, store);
    toggleGuidesVisible(store);
    expect(store.getState().ui.guidesVisible).toBe(false);
    expect(canDragGuides(store.getState())).toBe(false);
    expect(store.getState().ui.snap).toBe(true);
    toggleSnap(store);
    expect(store.getState().ui.snap).toBe(false);
  });
});
