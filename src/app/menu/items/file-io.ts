// File > Open, Save, Save As and Export. Open turns a decoded image or a `.pvs` project into a
// new document (an already-open project just becomes the active tab); Save writes the document
// as a project. A failure shows an error dialog that names the file and changes nothing else.
// Export opens the Export dialog, which runs the export itself.

import { createId, setActiveLayer } from '../../../core/document/ops';
import { findLayer, insertAt, parentOf, removeLayer } from '../../../core/document/tree';
import type { Document, LayerId, PixelLayer } from '../../../core/document/types';
import {
  chooseFileToOpen,
  failureTitle,
  isProjectPath,
  openProject,
  placeImage,
  readImageFile,
  samePath,
  saveProject,
  saveProjectAs,
  type FileActionFailure,
  type OpenedImage,
} from '../../../io/fileActions';
import {
  activateDocument,
  findDocumentByPath,
  markSaved,
  newDocumentFromPixels,
  openLoadedDocument,
} from '../../../state/actions/documents';
import { commitStructure } from '../../../state/actions/layers';
import { commitMove, isFloating } from '../../../state/actions/move';
import {
  beginTransform,
  cancelTransform,
  isTransforming,
  TRANSFORM_TOOL_ID,
} from '../../../state/actions/transform';
import { openDialog } from '../../../state/actions/ui';
import { getAppStore, type AppState, type AppStore } from '../../../state/store';
import { activateTool } from '../../../tools/registry';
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

// ---------------------------------------------------------------------------------------------
// File > Place

interface Placement {
  documentId: string;
  /** Document before the provisional insertion: the exact undo state of `Place`. */
  before: Document;
  /** Document with the placed layer inserted and active. */
  after: Document;
  layer: PixelLayer;
  pixels: Uint8ClampedArray;
  recorded: boolean;
}

/** Where a placed layer goes: directly above the active layer, else at the top of the root. */
function slotAbove(doc: Document, id: LayerId | null): { parentId: LayerId | null; index: number } {
  if (id !== null) {
    const parent = parentOf(doc.layers, id);
    if (parent !== undefined) {
      const siblings = parent === null ? doc.layers : parent.children;
      return {
        parentId: parent?.id ?? null,
        index: siblings.findIndex((layer) => layer.id === id) + 1,
      };
    }
  }
  return { parentId: null, index: doc.layers.length };
}

/**
 * Inserts the decoded image provisionally (no history yet): centred at native size, directly
 * above the active layer. Centring uses integer layer offsets because the compositor requires
 * them; half-pixel cases bias towards the top-left.
 */
function insertPlacedLayer(image: OpenedImage, store: AppStore): Placement | null {
  const state = store.getState();
  const documentId = state.activeDocumentId;
  const entry = documentId === null ? undefined : state.documents[documentId];
  if (!entry || documentId === null) return null;
  const before = entry.doc;
  const layer: PixelLayer = {
    id: createId(),
    kind: 'pixel',
    name: image.name,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: createId(),
    width: image.width,
    height: image.height,
    offsetX: Math.floor((before.width - image.width) / 2),
    offsetY: Math.floor((before.height - image.height) / 2),
  };
  const { parentId, index } = slotAbove(before, before.activeLayerId);
  const after = setActiveLayer(insertAt(before, layer, parentId, index), layer.id);
  const bufferStore = new Map(state.bufferStore);
  bufferStore.set(layer.buffer, image.pixels);
  store.setState({
    bufferStore,
    documents: { ...state.documents, [documentId]: { ...entry, doc: after } },
  });
  return { documentId, before, after, layer, pixels: image.pixels, recorded: false };
}

/**
 * Records the provisional insertion as `Place`. When the transform changed the pixels this step
 * is immediately followed by `Free Transform`: undoing a transformed placement first restores the
 * identity placement, and undoing once more removes the layer. An identity placement needs only
 * this one step.
 */
function commitPlacement(placement: Placement, store: AppStore): boolean {
  if (placement.recorded) return true;
  if (store.getState().activeDocumentId !== placement.documentId) return false;
  placement.recorded = commitStructure(store, 'Place', placement.before, placement.after, {
    added: new Map([[placement.layer.buffer, placement.pixels]]),
  });
  return placement.recorded;
}

/** Removes an uncommitted placement, restoring the exact pre-place document when nothing else changed. */
function discardPlacement(placement: Placement, store: AppStore): void {
  const state = store.getState();
  const entry = state.documents[placement.documentId];
  let documents = state.documents;
  if (entry && findLayer(entry.doc.layers, placement.layer.id)) {
    const doc =
      entry.doc === placement.after ? placement.before : removeLayer(entry.doc, placement.layer.id);
    documents = { ...state.documents, [placement.documentId]: { ...entry, doc } };
  }
  const bufferStore = new Map(state.bufferStore);
  bufferStore.delete(placement.layer.buffer);
  store.setState({ documents, bufferStore });
}

/**
 * File > Place: embeds the picked image as a pixel layer and opens Free Transform on it. The
 * insertion stays provisional while the session is open. Enter records `Place` (then
 * `Free Transform` when the box changed); Escape removes the layer like Photoshop, leaving no
 * history step. A Move float is committed and an older transform is cancelled before picking.
 */
export async function placeFile(): Promise<void> {
  const store = getAppStore();
  if (store.getState().activeDocumentId === null) return;
  if (isTransforming()) cancelTransform();
  if (isFloating()) await commitMove();

  const result = await placeImage();
  if (result.status === 'cancelled') return;
  if (result.status === 'failed') {
    showFileError(result);
    return;
  }

  const placement = insertPlacedLayer(result.image, store);
  if (!placement) return;
  const previous = store.getState().activeToolId;
  const back = previous === TRANSFORM_TOOL_ID ? 'move' : previous;
  const started = await beginTransform(store, {
    commitIdentity: true,
    beforeCommit: () => commitPlacement(placement, store),
    onEnd: (reason) => {
      if (reason === 'cancel') discardPlacement(placement, store);
      if (store.getState().activeToolId === TRANSFORM_TOOL_ID) activateTool(back, store);
    },
  });
  if (!started) {
    // A fully transparent image has nothing the transform session can lift; the layer still places.
    if (store.getState().documents[placement.documentId]?.doc === placement.after) {
      commitPlacement(placement, store);
    }
    return;
  }
  activateTool(TRANSFORM_TOOL_ID, store);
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
  {
    id: 'file.place',
    menu: 'File',
    order: 30,
    label: 'Place…',
    enabled: hasDocument,
    run: () => void placeFile(),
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
