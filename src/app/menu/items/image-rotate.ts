// Image > Rotate Canvas (exact quarter/half turns and flips), Trim… and Reveal All. The
// quarter turns and canvas-growing operations refit the view after committing.

import {
  canChangeImageSize,
  flipCanvas,
  revealAll,
  rotateCanvas,
} from '../../../state/actions/imageOps';
import { openDialog } from '../../../state/actions/ui';
import { getAppStore } from '../../../state/store';
import { refitView } from '../../dialogs/ImageSizeDialog';
import { TRIM_DIALOG_ID } from '../../dialogs/TrimDialog';
import type { MenuEntry } from '../menuModel';

async function runAndRefit(operation: () => Promise<boolean>): Promise<void> {
  if (!(await operation())) return;
  const { activeDocumentId } = getAppStore().getState();
  if (activeDocumentId !== null) refitView(activeDocumentId);
}

export const items: readonly MenuEntry[] = [
  {
    id: 'image.rotate.90-cw',
    menu: 'Image',
    submenu: 'Rotate Canvas',
    order: 30,
    label: '90° CW',
    enabled: canChangeImageSize,
    run: () => runAndRefit(() => rotateCanvas('90cw')),
  },
  {
    id: 'image.rotate.90-ccw',
    menu: 'Image',
    submenu: 'Rotate Canvas',
    order: 31,
    label: '90° CCW',
    enabled: canChangeImageSize,
    run: () => runAndRefit(() => rotateCanvas('90ccw')),
  },
  {
    id: 'image.rotate.180',
    menu: 'Image',
    submenu: 'Rotate Canvas',
    order: 32,
    label: '180°',
    enabled: canChangeImageSize,
    run: () => {
      void rotateCanvas('180');
    },
  },
  {
    id: 'image.flip.horizontal',
    menu: 'Image',
    submenu: 'Rotate Canvas',
    order: 34,
    label: 'Flip Canvas Horizontal',
    enabled: canChangeImageSize,
    run: () => {
      void flipCanvas('horizontal');
    },
  },
  {
    id: 'image.flip.vertical',
    menu: 'Image',
    submenu: 'Rotate Canvas',
    order: 35,
    label: 'Flip Canvas Vertical',
    enabled: canChangeImageSize,
    run: () => {
      void flipCanvas('vertical');
    },
  },
  {
    id: 'image.trim',
    menu: 'Image',
    order: 40,
    label: 'Trim…',
    enabled: canChangeImageSize,
    run: () => {
      openDialog(TRIM_DIALOG_ID);
    },
  },
  {
    id: 'image.reveal-all',
    menu: 'Image',
    order: 50,
    label: 'Reveal All',
    enabled: canChangeImageSize,
    run: () => runAndRefit(revealAll),
  },
];
