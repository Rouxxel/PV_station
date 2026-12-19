// File > Open (images) and File > Export. Open turns a decoded image into a new document; a
// failure shows an error dialog that names the file and changes nothing else. Export opens the
// Export dialog, which runs the export itself.

import { failureTitle, openImage, type FileActionFailure } from '../../../io/fileActions';
import { newDocumentFromPixels } from '../../../state/actions/documents';
import { openDialog } from '../../../state/actions/ui';
import type { AppState } from '../../../state/store';
import { openConfirm } from '../../dialogs/ConfirmDialog';
import { EXPORT_DIALOG_ID } from '../../dialogs/ExportDialog';
import type { MenuEntry } from '../menuModel';

function showFileError(failure: Pick<FileActionFailure, 'title' | 'reason'>): void {
  openConfirm({
    title: failure.title,
    message: failure.reason,
    actions: [{ label: 'OK', variant: 'primary' }],
  });
}

/** File > Open: a decoded image becomes a new, active, single-layer document. */
export async function openImageFile(): Promise<void> {
  const result = await openImage();
  if (result.status === 'cancelled') return;
  if (result.status === 'failed') {
    showFileError(result);
    return;
  }
  const { image } = result;
  try {
    newDocumentFromPixels({
      name: image.name,
      width: image.width,
      height: image.height,
      ppi: image.ppi,
      pixels: image.pixels,
    });
  } catch {
    showFileError({
      title: failureTitle('open', image.fileName),
      reason: 'The image size is not supported.',
    });
  }
}

const hasDocument = (state: AppState) => state.activeDocumentId !== null;

export const items: readonly MenuEntry[] = [
  {
    id: 'file.open',
    menu: 'File',
    order: 20,
    label: 'Open…',
    shortcut: { keys: 'Ctrl+O', context: 'global' },
    run: () => void openImageFile(),
  },
  { type: 'separator', id: 'file.export-separator', menu: 'File', order: 690 },
  {
    id: 'file.export',
    menu: 'File',
    order: 700,
    label: 'Export…',
    shortcut: { keys: 'Ctrl+Shift+E', context: 'global' },
    enabled: hasDocument,
    run: () => openDialog(EXPORT_DIALOG_ID),
  },
  { type: 'separator', id: 'file.close-separator', menu: 'File', order: 850 },
];
