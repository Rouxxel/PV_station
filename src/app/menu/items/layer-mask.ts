// Layer > Layer Mask: Reveal All, Hide All, From Selection, Enable/Disable, Invert, Apply, Delete.

import {
  activeMaskLayer,
  addMask,
  applyMask,
  canAddMask,
  canAddMaskFromSelection,
  canApplyMask,
  canEditMask,
  deleteMask,
  getPaintTarget,
  invertMask,
  toggleMaskEnabled,
} from '../../../state/actions/masks';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeDoc(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.doc;
}

const SUBMENU = 'Layer Mask';

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'layer.sep.mask', menu: 'Layer', order: 60 },
  {
    id: 'layer.mask.reveal-all',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 61,
    label: 'Reveal All',
    enabled: (state) => canAddMask(activeDoc(state)),
    run: () => {
      addMask('reveal');
    },
  },
  {
    id: 'layer.mask.hide-all',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 62,
    label: 'Hide All',
    enabled: (state) => canAddMask(activeDoc(state)),
    run: () => {
      addMask('hide');
    },
  },
  {
    id: 'layer.mask.from-selection',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 63,
    label: 'From Selection',
    enabled: (state) => canAddMaskFromSelection(activeDoc(state)),
    run: () => {
      addMask('selection');
    },
  },
  { type: 'separator', id: 'layer.mask.sep.edit', menu: 'Layer', submenu: SUBMENU, order: 64 },
  {
    id: 'layer.mask.enabled',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 65,
    label: 'Enabled',
    enabled: (state) => activeMaskLayer(activeDoc(state)) !== null,
    checked: (state) => activeMaskLayer(activeDoc(state))?.mask?.enabled === true,
    run: () => {
      toggleMaskEnabled();
    },
  },
  {
    id: 'layer.mask.invert',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 66,
    label: 'Invert',
    // Ctrl+I inverts the paint target: only the mask has an invert until adjustments exist.
    shortcut: { keys: 'Ctrl+I', context: 'global' },
    enabled: (state) => {
      const doc = activeDoc(state);
      return (
        doc !== undefined &&
        canEditMask(doc) &&
        getPaintTarget(state.activeDocumentId!, doc) === 'mask'
      );
    },
    run: () => {
      invertMask();
    },
  },
  {
    id: 'layer.mask.apply',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 67,
    label: 'Apply',
    enabled: (state) => canApplyMask(activeDoc(state)),
    run: () => {
      applyMask();
    },
  },
  {
    id: 'layer.mask.delete',
    menu: 'Layer',
    submenu: SUBMENU,
    order: 68,
    label: 'Delete',
    enabled: (state) => canEditMask(activeDoc(state)),
    run: () => {
      deleteMask();
    },
  },
];
