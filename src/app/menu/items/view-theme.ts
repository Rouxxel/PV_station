// View > Theme > Carbon / Lab.

import { setTheme } from '../../../state/actions/ui';
import type { Theme } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function themeItem(theme: Theme, label: string, order: number): MenuEntry {
  return {
    id: `view.theme.${theme}`,
    menu: 'View',
    submenu: 'Theme',
    order,
    label,
    checked: (state) => state.ui.theme === theme,
    run: () => setTheme(theme),
  };
}

export const items: readonly MenuEntry[] = [
  themeItem('carbon', 'Carbon', 900),
  themeItem('lab', 'Lab', 910),
];
