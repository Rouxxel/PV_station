// Select menu basics: All, Deselect, Reselect, Inverse (PRD §2.4).

import {
  canDeselect,
  canInvertSelection,
  canReselect,
  canSelectAll,
  deselect,
  invertSelection,
  reselect,
  selectAll,
} from '../../../state/actions/selection';
import type { MenuEntry } from '../menuModel';

export const items: readonly MenuEntry[] = [
  {
    id: 'select.all',
    menu: 'Select',
    order: 10,
    label: 'All',
    shortcut: { keys: 'Ctrl+A', context: 'global' },
    enabled: canSelectAll,
    run: () => {
      selectAll();
    },
  },
  {
    id: 'select.deselect',
    menu: 'Select',
    order: 20,
    label: 'Deselect',
    shortcut: { keys: 'Ctrl+D', context: 'global' },
    enabled: canDeselect,
    run: () => {
      deselect();
    },
  },
  {
    id: 'select.reselect',
    menu: 'Select',
    order: 30,
    label: 'Reselect',
    shortcut: { keys: 'Ctrl+Shift+D', context: 'global' },
    enabled: canReselect,
    run: () => {
      reselect();
    },
  },
  {
    id: 'select.inverse',
    menu: 'Select',
    order: 40,
    label: 'Inverse',
    shortcut: { keys: 'Ctrl+Shift+I', context: 'global' },
    enabled: canInvertSelection,
    run: () => {
      invertSelection();
    },
  },
];
