// File > New / Close, plus the close request shared with the document tabs: a document with
// unsaved changes asks Save / Don't Save / Cancel first.

import { closeDocument } from '../../../state/actions/documents';
import { openDialog } from '../../../state/actions/ui';
import { getAppStore, type AppState } from '../../../state/store';
import { openConfirm } from '../../dialogs/ConfirmDialog';
import { NEW_DOCUMENT_DIALOG_ID } from '../../dialogs/NewDocumentDialog';
import type { MenuEntry } from '../menuModel';
import { saveDocument } from './file-io';

export function openNewDocumentDialog(): void {
  openDialog(NEW_DOCUMENT_DIALOG_ID);
}

/** Closes a clean document at once; a dirty one asks first. Unknown ids are ignored. */
export function requestCloseDocument(id: string): void {
  const entry = getAppStore().getState().documents[id];
  if (!entry) return;
  if (!entry.dirty) {
    closeDocument(id);
    return;
  }
  openConfirm({
    title: { label: 'SAVE CHANGES TO', name: entry.doc.name, suffix: '?' },
    message: 'Changes made since the document was opened are lost if it closes without saving.',
    actions: [
      { label: "Don't Save", variant: 'destructive', run: () => closeDocument(id) },
      { label: 'Cancel' },
      {
        label: 'Save',
        variant: 'primary',
        // Save As when the document has no project file; close only once the file is written.
        run: () => {
          void saveDocument(id).then((saved) => {
            if (saved) closeDocument(id);
          });
        },
      },
    ],
  });
}

const hasDocument = (state: AppState) => state.activeDocumentId !== null;

export const items: readonly MenuEntry[] = [
  {
    id: 'file.new',
    menu: 'File',
    order: 10,
    label: 'New…',
    shortcut: { keys: 'Ctrl+N', context: 'global' },
    run: openNewDocumentDialog,
  },
  {
    id: 'file.close',
    menu: 'File',
    order: 900,
    label: 'Close',
    shortcut: { keys: 'Ctrl+W', context: 'global' },
    enabled: hasDocument,
    run: () => {
      const id = getAppStore().getState().activeDocumentId;
      if (id !== null) requestCloseDocument(id);
    },
  },
];
