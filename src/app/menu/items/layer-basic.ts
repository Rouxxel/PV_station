// Layer > New > Layer, Duplicate Layers, Delete Layers and Layer > Arrange.

import {
  addLayer,
  arrangeLayers,
  deleteLayers,
  duplicateLayers,
  type ArrangeDirection,
} from '../../../state/actions/layers';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeDoc(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.doc;
}

function hasSelection(state: AppState): boolean {
  const doc = activeDoc(state);
  return doc !== undefined && (doc.activeLayerId !== null || doc.selectedLayerIds.length > 0);
}

function arrangeItem(
  direction: ArrangeDirection,
  label: string,
  order: number,
  keys: string,
  alternateKeys?: string[],
): MenuEntry {
  return {
    id: `layer.arrange.${direction}`,
    menu: 'Layer',
    submenu: 'Arrange',
    order,
    label,
    // Shift turns `]` / `[` into `}` / `{` on US layouts: match both.
    shortcut: { keys, context: 'global', ...(alternateKeys ? { alternateKeys } : {}) },
    enabled: hasSelection,
    run: () => {
      arrangeLayers(direction);
    },
  };
}

export const items: readonly MenuEntry[] = [
  {
    id: 'layer.new.layer',
    menu: 'Layer',
    submenu: 'New',
    order: 10,
    label: 'Layer',
    shortcut: { keys: 'Ctrl+Shift+N', context: 'global' },
    enabled: (state) => activeDoc(state) !== undefined,
    run: () => {
      addLayer();
    },
  },
  {
    id: 'layer.duplicate',
    menu: 'Layer',
    order: 20,
    label: 'Duplicate Layers',
    shortcut: { keys: 'Ctrl+J', context: 'global' },
    enabled: hasSelection,
    run: () => {
      duplicateLayers();
    },
  },
  {
    id: 'layer.delete',
    menu: 'Layer',
    order: 30,
    label: 'Delete Layers',
    enabled: hasSelection,
    run: () => {
      deleteLayers();
    },
  },
  { type: 'separator', id: 'layer.sep.arrange', menu: 'Layer', order: 40 },
  arrangeItem('front', 'Bring to Front', 50, 'Ctrl+Shift+]', ['Ctrl+Shift+}']),
  arrangeItem('forward', 'Bring Forward', 51, 'Ctrl+]'),
  arrangeItem('backward', 'Send Backward', 52, 'Ctrl+['),
  arrangeItem('back', 'Send to Back', 53, 'Ctrl+Shift+[', ['Ctrl+Shift+{']),
];
