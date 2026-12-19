// View > Rulers (Ctrl+R): shows or hides the top and left rulers.

import { toggleRulers } from '../../../state/actions/ui';
import type { MenuEntry } from '../menuModel';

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
