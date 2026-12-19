// Select > Modify > Expand… / Contract… / Smooth… / Feather… / Border… (PRD §2.4): each opens
// the amount dialog; enabled only while the active document has a selection.

import { canModifySelection, type ModifyKind } from '../../../state/actions/selection';
import { openDialog } from '../../../state/actions/ui';
import { SELECT_MODIFY_DIALOG_ID } from '../../dialogs/SelectModifyDialog';
import type { Shortcut } from '../../shortcuts';
import type { MenuEntry, MenuItem } from '../menuModel';

function modifyItem(kind: ModifyKind, label: string, order: number, shortcut?: Shortcut): MenuItem {
  return {
    id: `select.modify.${kind}`,
    menu: 'Select',
    submenu: 'Modify',
    order,
    label: `${label}\u2026`,
    ...(shortcut ? { shortcut } : {}),
    enabled: canModifySelection,
    run: () => {
      openDialog(SELECT_MODIFY_DIALOG_ID, { kind });
    },
  };
}

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'select.modify-separator', menu: 'Select', order: 45 },
  modifyItem('expand', 'Expand', 50),
  modifyItem('contract', 'Contract', 51),
  modifyItem('smooth', 'Smooth', 52),
  modifyItem('feather', 'Feather', 53, { keys: 'Shift+F6', context: 'global' }),
  modifyItem('border', 'Border', 54),
];
