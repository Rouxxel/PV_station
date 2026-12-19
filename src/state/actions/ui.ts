// Workspace UI preferences: theme and panel visibility (both persisted by the store).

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
