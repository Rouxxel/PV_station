import { defineConfig, devices } from '@playwright/test';

// The config runs in Node, but @types/node is not part of the toolchain.
declare const process: { env: Record<string, string | undefined> };

// PW_PORT lets parallel checkouts run the suite without fighting over the default dev port.
const port = Number(process.env['PW_PORT'] ?? 1420);
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: 'e2e',
  testIgnore: ['bench/**'],
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
