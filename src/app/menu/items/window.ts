// Window > panel visibility toggles.

import { togglePanel } from '../../../state/actions/ui';
import type { MenuEntry } from '../menuModel';

function panelItem(panel: string, label: string, order: number): MenuEntry {
  return {
    id: `window.panel.${panel}`,
    menu: 'Window',
    order,
    label,
    checked: (state) => state.ui.panels[panel] ?? false,
    run: () => togglePanel(panel),
  };
}

export const items: readonly MenuEntry[] = [
  panelItem('properties', 'Properties', 10),
  panelItem('layers', 'Layers', 20),
];
