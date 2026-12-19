// View > Rulers (Ctrl+R): shows or hides the top and left rulers.

import { getAppStore, type AppStore } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

/** Flips `ui.rulers`. Kept beside its menu item: nothing else toggles the rulers yet. */
export function toggleRulers(store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  store.setState({ ui: { ...ui, rulers: !ui.rulers } });
}

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'view.rulers-separator', menu: 'View', order: 1090 },
  {
    id: 'view.rulers',
    menu: 'View',
    order: 1100,
    label: 'Rulers',
    shortcut: { keys: 'Ctrl+R', context: 'global' },
    checked: (state) => state.ui.rulers,
    run: () => toggleRulers(),
  },
];
