// Select > Edit in Quick Mask Mode (Q, PRD §2.6): toggles Quick Mask on the active document. A
// check item, so the menu shows whether Quick Mask is on. Quick Mask is a mode of the document,
// not a tool: Brush and Eraser paint it while it is on (`state/actions/paint.ts`).

import {
  canToggleQuickMask,
  isQuickMaskState,
  toggleQuickMask,
} from '../../../state/actions/selection';
import type { MenuEntry } from '../menuModel';

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'select.quick-mask-separator', menu: 'Select', order: 85 },
  {
    id: 'select.quick-mask',
    menu: 'Select',
    order: 90,
    label: 'Edit in Quick Mask Mode',
    // Like tool letters: live on the canvas, never while typing.
    shortcut: { keys: 'Q', context: 'canvas' },
    enabled: canToggleQuickMask,
    checked: isQuickMaskState,
    run: () => {
      toggleQuickMask();
    },
  },
];
