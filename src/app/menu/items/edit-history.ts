// Edit > Undo / Redo for the active document.

import { redo, undo } from '../../../state/actions/history';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeHistory(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.history;
}

export const items: readonly MenuEntry[] = [
  {
    id: 'edit.undo',
    menu: 'Edit',
    order: 10,
    label: 'Undo',
    shortcut: { keys: 'Ctrl+Z', context: 'global' },
    enabled: (state) => activeHistory(state)?.canUndo ?? false,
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
    enabled: (state) => activeHistory(state)?.canRedo ?? false,
    run: () => {
      redo();
    },
  },
];
