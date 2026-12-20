// View > Show Guides (Ctrl+;) / Lock Guides (Ctrl+Alt+;) / Clear Guides / New Guide… and
// View > Snap (Ctrl+Shift+;), below Rulers (PRD §2.7). Snapping applies to guide drags now and
// to the tools that snap.

import {
  clearGuides,
  guidesLocked,
  hasGuides,
  toggleGuidesLocked,
} from '../../../state/actions/guides';
import { openDialog, toggleGuidesVisible, toggleSnap } from '../../../state/actions/ui';
import type { AppState } from '../../../state/store';
import { NEW_GUIDE_DIALOG_ID } from '../../dialogs/NewGuideDialog';
import type { MenuEntry } from '../menuModel';

const hasDocument = (state: AppState) => state.activeDocumentId !== null;

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'view.guides-separator', menu: 'View', order: 1190 },
  {
    id: 'view.show-guides',
    menu: 'View',
    order: 1200,
    label: 'Show Guides',
    shortcut: { keys: 'Ctrl+;', context: 'global' },
    checked: (state) => state.ui.guidesVisible,
    run: () => toggleGuidesVisible(),
  },
  {
    id: 'view.lock-guides',
    menu: 'View',
    order: 1210,
    label: 'Lock Guides',
    shortcut: { keys: 'Ctrl+Alt+;', context: 'global' },
    enabled: hasDocument,
    checked: guidesLocked,
    run: () => {
      toggleGuidesLocked();
    },
  },
  {
    id: 'view.clear-guides',
    menu: 'View',
    order: 1220,
    label: 'Clear Guides',
    enabled: hasGuides,
    run: () => {
      clearGuides();
    },
  },
  {
    id: 'view.new-guide',
    menu: 'View',
    order: 1230,
    label: 'New Guide\u2026',
    enabled: hasDocument,
    run: () => openDialog(NEW_GUIDE_DIALOG_ID),
  },
  { type: 'separator', id: 'view.snap-separator', menu: 'View', order: 1290 },
  {
    id: 'view.snap',
    menu: 'View',
    order: 1300,
    label: 'Snap',
    // Shift turns `;` into `:` on US-style layouts.
    shortcut: { keys: 'Ctrl+Shift+;', context: 'global', alternateKeys: ['Ctrl+Shift+:'] },
    checked: (state) => state.ui.snap,
    run: () => toggleSnap(),
  },
];
