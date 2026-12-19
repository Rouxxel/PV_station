// Layer > Merge Down, Merge Visible and Flatten Image.
//
// Merge Visible has no shortcut: Photoshop's Ctrl+Shift+E is File > Export here.

import {
  flattenBlocker,
  flattenImage,
  mergeDown,
  mergeDownBlocker,
  mergeVisible,
  mergeVisibleBlocker,
} from '../../../state/actions/layerMerge';
import type { Document } from '../../../core/document/types';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeDoc(state: AppState): Document | undefined {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.doc;
}

/** Enabled when a document is open and the merge has no blocker. */
function canRun(blocker: (doc: Document) => string | null) {
  return (state: AppState): boolean => {
    const doc = activeDoc(state);
    return doc !== undefined && blocker(doc) === null;
  };
}

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'layer.sep.merge', menu: 'Layer', order: 60 },
  {
    id: 'layer.merge.down',
    menu: 'Layer',
    order: 61,
    label: 'Merge Down',
    shortcut: { keys: 'Ctrl+E', context: 'global' },
    enabled: canRun(mergeDownBlocker),
    run: () => {
      mergeDown();
    },
  },
  {
    id: 'layer.merge.visible',
    menu: 'Layer',
    order: 62,
    label: 'Merge Visible',
    enabled: canRun(mergeVisibleBlocker),
    run: () => {
      mergeVisible();
    },
  },
  {
    id: 'layer.flatten',
    menu: 'Layer',
    order: 63,
    label: 'Flatten Image',
    enabled: canRun(flattenBlocker),
    run: () => {
      flattenImage();
    },
  },
];
