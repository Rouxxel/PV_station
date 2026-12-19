// View > Zoom In / Zoom Out / Fit on Screen / Actual Pixels for the active document's view, below the
// Theme submenu.

import { zoomIn, zoomOut, type Viewport } from '../../../core/geometry/viewport';
import type { Document } from '../../../core/document/types';
import { getAppStore, type AppState } from '../../../state/store';
import {
  actualPixelsViewport,
  fitViewport,
  getViewport,
  setViewport,
} from '../../canvas/viewportState';
import type { MenuEntry } from '../menuModel';

const hasDocument = (state: AppState) => state.activeDocumentId !== null;

/** Applies `change` to the active document's viewport; a no-op before its view is measured. */
function updateActiveView(change: (v: Viewport, doc: Document) => Viewport): void {
  const state = getAppStore().getState();
  const id = state.activeDocumentId;
  const entry = id === null ? undefined : state.documents[id];
  const current = id === null ? undefined : getViewport(id);
  if (id === null || !entry || !current) return;
  setViewport(id, change(current, entry.doc));
}

export const items: readonly MenuEntry[] = [
  {
    id: 'view.zoom-in',
    menu: 'View',
    order: 1000,
    label: 'Zoom In',
    shortcut: { keys: 'Ctrl+=', context: 'global', alternateKeys: ['Ctrl++', 'Ctrl+Shift++'] },
    enabled: hasDocument,
    run: () => updateActiveView((v) => zoomIn(v)),
  },
  {
    id: 'view.zoom-out',
    menu: 'View',
    order: 1010,
    label: 'Zoom Out',
    shortcut: { keys: 'Ctrl+-', context: 'global' },
    enabled: hasDocument,
    run: () => updateActiveView((v) => zoomOut(v)),
  },
  {
    id: 'view.fit',
    menu: 'View',
    order: 1020,
    label: 'Fit on Screen',
    shortcut: { keys: 'Ctrl+0', context: 'global' },
    enabled: hasDocument,
    run: () => updateActiveView(fitViewport),
  },
  {
    id: 'view.actual-pixels',
    menu: 'View',
    order: 1030,
    label: 'Actual Pixels',
    shortcut: { keys: 'Ctrl+1', context: 'global' },
    enabled: hasDocument,
    run: () => updateActiveView(actualPixelsViewport),
  },
  { type: 'separator', id: 'view.zoom-separator', menu: 'View', order: 950 },
];
