// Workspace UI state: theme and panel visibility (persisted by the store), rulers, guides and
// snapping, and the open dialog.

import { getAppStore, type AppStore, type Theme } from '../store';

export function setTheme(theme: Theme, store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  if (ui.theme === theme) return;
  store.setState({ ui: { ...ui, theme } });
}

/** Shows a hidden panel or hides a visible one; an unknown panel id counts as hidden. */
export function togglePanel(id: string, store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  store.setState({ ui: { ...ui, panels: { ...ui.panels, [id]: !(ui.panels[id] ?? false) } } });
}

/** Shows the top and left rulers when hidden, hides them when shown. */
export function toggleRulers(store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  store.setState({ ui: { ...ui, rulers: !ui.rulers } });
}

/** View > Show Guides: shows or hides the guides of every document (never part of exports). */
export function toggleGuidesVisible(store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  store.setState({ ui: { ...ui, guidesVisible: !ui.guidesVisible } });
}

/** Shows the guides (a new guide dragged from a ruler makes them visible). */
export function showGuides(store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  if (ui.guidesVisible) return;
  store.setState({ ui: { ...ui, guidesVisible: true } });
}

/** View > Snap: switches snapping on or off. */
export function toggleSnap(store: AppStore = getAppStore()): void {
  const { ui } = store.getState();
  store.setState({ ui: { ...ui, snap: !ui.snap } });
}

/** Opens the modal dialog registered under `id` (replacing any open one). */
export function openDialog(
  id: string,
  props: Record<string, unknown> = {},
  store: AppStore = getAppStore(),
): void {
  store.setState({ dialog: { id, props } });
}

/** Closes the open dialog, if any. */
export function closeDialog(store: AppStore = getAppStore()): void {
  if (store.getState().dialog === null) return;
  store.setState({ dialog: null });
}
