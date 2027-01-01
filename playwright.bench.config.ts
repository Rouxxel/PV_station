import { defineConfig, devices } from '@playwright/test';

// The config runs in Node, but @types/node is not part of the toolchain.
declare const process: { env: Record<string, string | undefined> };

// PW_PORT keeps parallel checkouts apart. The standalone benchmark defaults to 1439; workers
// override it with their assigned port. It must never use the user's dev-server port 1420.
const port = Number(process.env['PW_PORT'] ?? 1439);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: 'e2e/bench',
  fullyParallel: false,
  workers: 1,
  timeout: 20 * 60_000,
  reporter: 'list',
  use: {
    baseURL,
    // Headed Chromium uses the machine's real GPU instead of the headless SwiftShader path.
    headless: false,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    launchOptions: {
      args: [
        // Precise heap numbers and harness-triggered GC make memory deltas repeatable; neither
        // flag changes rendering. measureUserAgentSpecificMemory remains the primary source.
        '--enable-precise-memory-info',
        '--js-flags=--expose-gc',
      ],
    },
  },
  projects: [
    { name: 'video', testMatch: 'preview-responsiveness.spec.ts' },
    {
      name: 'chromium-headed-gpu',
      testMatch: 'bench.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      },
    },
    {
      name: 'chromium-headless-autosave',
      testMatch: 'idle-responsiveness.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        // Use Chromium's unified headless mode so task instrumentation matches the full browser.
        channel: 'chromium',
        headless: true,
      },
    },
  ],
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
