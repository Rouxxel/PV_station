import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (AESTHETICS.md §3.1): no CDN, no runtime network requests.
import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource/doto/500.css';
import '@fontsource/doto/700.css';
import './app/theme.css';
import { App } from './App.tsx';

// Default theme until the persisted theme switch exists.
document.documentElement.dataset['theme'] = 'carbon';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element in index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
