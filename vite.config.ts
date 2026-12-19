import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// gallery.html and harness.html are dev-only pages: the dev server serves them,
// but the production build only bundles index.html.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    rolldownOptions: {
      input: 'index.html',
    },
  },
});
