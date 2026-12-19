import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (AESTHETICS.md §3.1): no CDN, no runtime network requests.
import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource/doto/500.css';
import '@fontsource/doto/700.css';
import './app/theme.css';
import { App } from './App.tsx';
import { installShortcutHandler } from './app/shortcuts';
import { commit } from './state/actions/history';
import { newDocument } from './state/actions/documents';
import { getAppStore } from './state/store';

// The persisted theme drives `data-theme` on <html> (AESTHETICS.md §10).
const store = getAppStore();
const applyTheme = () => {
  document.documentElement.dataset['theme'] = store.getState().ui.theme;
};
applyTheme();
store.subscribe((state, previous) => {
  if (state.ui.theme !== previous.ui.theme) applyTheme();
});

installShortcutHandler(window);

// Dev-only hook so end-to-end tests can drive and inspect the store; stripped from builds.
if (import.meta.env.DEV) {
  Object.assign(window, { __pvStore: store, __pvActions: { newDocument, commit } });
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element in index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
