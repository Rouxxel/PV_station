// Layer > New > Group and the Group/Ungroup commands for the layer tree.

import { addGroup, groupLayers, ungroupLayers } from '../../../state/actions/groups';
import { topSelectedLayers } from '../../../state/actions/layers';
import type { Document } from '../../../core/document/types';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeDoc(state: AppState): Document | undefined {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.doc;
}

function canAddGroup(state: AppState): boolean {
  return activeDoc(state) !== undefined;
}

function canGroupLayers(state: AppState): boolean {
  const doc = activeDoc(state);
  return doc !== undefined && topSelectedLayers(doc).length > 0;
}

function canUngroupLayers(state: AppState): boolean {
  const doc = activeDoc(state);
  return doc !== undefined && topSelectedLayers(doc).some((layer) => layer.kind === 'group');
}

export const items: readonly MenuEntry[] = [
  {
    id: 'layer.new.group',
    menu: 'Layer',
    submenu: 'New',
    order: 11,
    label: 'Group',
    enabled: canAddGroup,
    run: () => {
      addGroup();
    },
  },
  { type: 'separator', id: 'layer.sep.groups', menu: 'Layer', order: 54 },
  {
    id: 'layer.group',
    menu: 'Layer',
    order: 55,
    label: 'Group Layers',
    shortcut: { keys: 'Ctrl+G', context: 'global' },
    enabled: canGroupLayers,
    run: () => {
      groupLayers();
    },
  },
  {
    id: 'layer.ungroup',
    menu: 'Layer',
    order: 56,
    label: 'Ungroup Layers',
    shortcut: { keys: 'Ctrl+Shift+G', context: 'global' },
    enabled: canUngroupLayers,
    run: () => {
      ungroupLayers();
    },
  },
];
