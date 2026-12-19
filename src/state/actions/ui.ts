// Workspace UI state: theme, panel and ruler visibility (persisted by the store) and the open dialog.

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
