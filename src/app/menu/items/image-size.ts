// Image > Image Size… (Ctrl+Alt+I) and Canvas Size… (Ctrl+Alt+C): both open their dialogs and
// need an open document outside Quick Mask.

import { canChangeImageSize } from '../../../state/actions/imageOps';
import { openDialog } from '../../../state/actions/ui';
import { CANVAS_SIZE_DIALOG_ID } from '../../dialogs/CanvasSizeDialog';
import { IMAGE_SIZE_DIALOG_ID } from '../../dialogs/ImageSizeDialog';
import type { MenuEntry } from '../menuModel';

export const items: readonly MenuEntry[] = [
  {
    id: 'image.size',
    menu: 'Image',
    order: 10,
    label: 'Image Size…',
    shortcut: { keys: 'Ctrl+Alt+I', context: 'global' },
    enabled: canChangeImageSize,
    run: () => {
      openDialog(IMAGE_SIZE_DIALOG_ID);
    },
  },
  {
    id: 'image.canvas-size',
    menu: 'Image',
    order: 20,
    label: 'Canvas Size…',
    shortcut: { keys: 'Ctrl+Alt+C', context: 'global' },
    enabled: canChangeImageSize,
    run: () => {
      openDialog(CANVAS_SIZE_DIALOG_ID);
    },
  },
];
