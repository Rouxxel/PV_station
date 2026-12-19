// File > Open, Save, Save As and Export. Open turns a decoded image or a `.pvs` project into a
// new document (an already-open project just becomes the active tab); Save writes the document
// as a project. A failure shows an error dialog that names the file and changes nothing else.
// Export opens the Export dialog, which runs the export itself.

import {
  chooseFileToOpen,
  failureTitle,
  isProjectPath,
  openProject,
  readImageFile,
  samePath,
  saveProject,
  saveProjectAs,
  type FileActionFailure,
} from '../../../io/fileActions';
import {
  activateDocument,
  findDocumentByPath,
  markSaved,
  newDocumentFromPixels,
  openLoadedDocument,
} from '../../../state/actions/documents';
import { openDialog } from '../../../state/actions/ui';
import { getAppStore, type AppState } from '../../../state/store';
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

/**
 * A `.pvs` project becomes a new, clean, active document with its file path; a project that is
 * already open is activated instead of opened twice.
 */
export async function openProjectFile(path: string): Promise<void> {
  const existing = findDocumentByPath(path, samePath);
  if (existing !== null) {
    activateDocument(existing);
    return;
  }
  const result = await openProject(path);
  if (result.status === 'failed') {
    showFileError(result);
    return;
  }
  const { opened } = result;
  // The same file may have been opened while this one was being read.
  const again = findDocumentByPath(path, samePath);
  if (again !== null) {
    activateDocument(again);
    return;
  }
  openLoadedDocument({
    doc: opened.project.doc,
    buffers: opened.project.buffers,
    name: opened.name,
    filePath: opened.path,
  });
}

/** File > Open: an image becomes a single-layer document, a project its saved document. */
export async function openFile(): Promise<void> {
  const chosen = await chooseFileToOpen();
  if (chosen.status === 'cancelled') return;
  if (chosen.status === 'failed') {
    showFileError(chosen);
    return;
  }
  if (isProjectPath(chosen.path)) await openProjectFile(chosen.path);
  else await openImageFile(chosen.path);
}

/** A decoded image becomes a new, active, single-layer document. */
export async function openImageFile(path: string): Promise<void> {
  const result = await readImageFile(path);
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

/**
 * Saves a document as a project: Save writes over its project file (Save As when it has none),
 * Save As always asks. On success the document takes the file's path and name and turns clean;
 * a failure keeps it dirty and shows an error. Resolves true only when the file was written.
 */
export async function saveDocument(id: string, mode: 'save' | 'saveAs' = 'save'): Promise<boolean> {
  const entry = getAppStore().getState().documents[id];
  if (!entry) return false;
  const { doc } = entry;
  // Buffers are replaced on edit, never mutated: a copy of the map is a consistent snapshot.
  const buffers = new Map(getAppStore().getState().bufferStore);
  const result =
    mode === 'save'
      ? await saveProject(doc, buffers, entry.filePath)
      : await saveProjectAs(doc, buffers);
  if (result.status === 'cancelled') return false;
  if (result.status === 'failed') {
    showFileError(result);
    return false;
  }
  markSaved(id, doc, result.saved.path, result.saved.name);
  return true;
}

function saveActive(mode: 'save' | 'saveAs'): void {
  const id = getAppStore().getState().activeDocumentId;
  if (id !== null) void saveDocument(id, mode);
}

const hasDocument = (state: AppState) => state.activeDocumentId !== null;

export const items: readonly MenuEntry[] = [
  {
    id: 'file.open',
    menu: 'File',
    order: 20,
    label: 'Open…',
    shortcut: { keys: 'Ctrl+O', context: 'global' },
    run: () => void openFile(),
  },
  { type: 'separator', id: 'file.save-separator', menu: 'File', order: 290 },
  {
    id: 'file.save',
    menu: 'File',
    order: 300,
    label: 'Save',
    shortcut: { keys: 'Ctrl+S', context: 'global' },
    enabled: hasDocument,
    run: () => saveActive('save'),
  },
  {
    id: 'file.save-as',
    menu: 'File',
    order: 310,
    label: 'Save As…',
    shortcut: { keys: 'Ctrl+Shift+S', context: 'global' },
    enabled: hasDocument,
    run: () => saveActive('saveAs'),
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
