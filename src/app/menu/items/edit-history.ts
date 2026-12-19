// Edit > Undo / Redo for the active document.

import { hasPendingHistory, redo, undo } from '../../../state/actions/history';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeHistory(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.history;
}

// A pending pixel-history push counts as available: the request is queued behind it and runs once
// the stroke is recorded, so Ctrl+Z right after a stroke is never ignored.
function canStep(state: AppState, step: 'canUndo' | 'canRedo'): boolean {
  const history = activeHistory(state);
  return history !== undefined && (history[step] || hasPendingHistory(history));
}

export const items: readonly MenuEntry[] = [
  {
    id: 'edit.undo',
    menu: 'Edit',
    order: 10,
    label: 'Undo',
    shortcut: { keys: 'Ctrl+Z', context: 'global' },
    enabled: (state) => canStep(state, 'canUndo'),
    run: () => {
      undo();
    },
  },
  {
    id: 'edit.redo',
    menu: 'Edit',
    order: 20,
    label: 'Redo',
    shortcut: { keys: 'Ctrl+Shift+Z', context: 'global', alternateKeys: ['Ctrl+Y'] },
    enabled: (state) => canStep(state, 'canRedo'),
    run: () => {
      redo();
    },
  },
];
