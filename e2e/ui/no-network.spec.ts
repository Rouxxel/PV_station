import { expect, test, type Page } from '@playwright/test';

// Phase 1 is an offline application. This spec observes the browser at three layers while a real
// editing workflow runs: Playwright's request/websocket events, browser-level routing, and the
// page's network APIs. The API probe also catches a remote fetch that the CSP would block before
// it reaches the network. Service workers are not expected to exist; registration attempts are
// recorded, and browser routing still observes worker traffic where Chromium exposes it.

type CodecModule = typeof import('../../src/io/imageCodec.ts');
type GeometryModule = typeof import('../../src/core/geometry/viewport.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type NativeModule = typeof import('../../src/io/native.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');

interface Modules {
  codec: CodecModule;
  geometry: GeometryModule;
  history: HistoryModule;
  native: NativeModule;
  registry: RegistryModule;
  store: StoreModule;
  viewport: ViewportStateModule;
}

interface NetworkApiCall {
  api: string;
  url: string;
}

interface TestWindow {
  __m902: Modules & {
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
  __m902NetworkCalls: NetworkApiCall[];
}

interface NetworkObservation {
  source: string;
  url: string;
}

const FIXTURE_PATH = '/virtual/pictures/offline-source.png';
const PROJECT_PATH = '/virtual/projects/offline-work.pvs';
const EXPORT_PATH = '/virtual/exports/offline-work.png';
const WIDTH = 48;
const HEIGHT = 36;

test.use({ viewport: { width: 1280, height: 800 } });

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]'
  );
}

function isLocalNetworkUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return true;
  try {
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

async function startMonitoredApp(page: Page): Promise<NetworkObservation[]> {
  const observed: NetworkObservation[] = [];
  const record = (source: string, url: string) => {
    observed.push({ source, url });
  };

  page.on('request', (request) => record(`page:${request.resourceType()}`, request.url()));
  page.on('websocket', (socket) => record('page:websocket', socket.url()));

  await page.context().route('**/*', async (route) => {
    record(`route:${route.request().resourceType()}`, route.request().url());
    await route.continue();
  });

  await page.context().addInitScript(() => {
    const probeWindow = window as unknown as {
      __m902NetworkCalls: { api: string; url: string }[];
    };
    probeWindow.__m902NetworkCalls = [];
    const record = (api: string, value: unknown) => {
      const raw =
        value instanceof Request ? value.url : value instanceof URL ? value.href : String(value);
      let url = raw;
      try {
        url = new URL(raw, window.location.href).href;
      } catch {
        // Unparseable values are kept verbatim: they fail the allowlist below.
      }
      probeWindow.__m902NetworkCalls.push({ api, url });
    };

    try {
      const originalFetch = window.fetch.bind(window);
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        record('fetch', input);
        return originalFetch(input, init);
      }) as typeof window.fetch;
    } catch {
      // Browser request events remain in place if a webview makes fetch read-only.
    }

    try {
      const originalOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest,
        ...args: Parameters<XMLHttpRequest['open']>
      ) {
        record('xhr-open', args[1]);
        return originalOpen.apply(this, args);
      } as typeof XMLHttpRequest.prototype.open;
    } catch {
      // Browser request events remain in place if XHR cannot be patched.
    }

    try {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args, newTarget) {
          record('websocket', args[0]);
          return Reflect.construct(target, args, newTarget);
        },
      });
    } catch {
      // Playwright websocket events remain in place if the constructor is read-only.
    }

    try {
      const NativeEventSource = window.EventSource;
      window.EventSource = new Proxy(NativeEventSource, {
        construct(target, args, newTarget) {
          record('event-source', args[0]);
          return Reflect.construct(target, args, newTarget);
        },
      });
    } catch {
      // EventSource is unused in Phase 1; request events are the fallback.
    }

    try {
      const NativeWorker = window.Worker;
      window.Worker = new Proxy(NativeWorker, {
        construct(target, args, newTarget) {
          record('worker', args[0]);
          return Reflect.construct(target, args, newTarget);
        },
      });
    } catch {
      // Worker script requests still appear as browser requests.
    }

    try {
      const originalSendBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = ((url: string | URL, data?: BodyInit | null) => {
        record('send-beacon', url);
        return originalSendBeacon(url, data);
      }) as typeof navigator.sendBeacon;
    } catch {
      // sendBeacon is unused in Phase 1; request events are the fallback.
    }

    try {
      if ('serviceWorker' in navigator) {
        const container = navigator.serviceWorker;
        const originalRegister = container.register.bind(container);
        container.register = ((scriptURL: string | URL, options?: RegistrationOptions) => {
          record('service-worker-register', scriptURL);
          return originalRegister(scriptURL, options);
        }) as typeof container.register;
      }
    } catch {
      // A service worker itself would still be visible through browser request events.
    }
  });

  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  return observed;
}

async function installFileHooks(page: Page) {
  await page.evaluate(
    async ({ path, width, height }) => {
      const load = async <T>(url: string) => (await import(url)) as T;
      const modules: Modules = {
        codec: await load('/src/io/imageCodec.ts'),
        geometry: await load('/src/core/geometry/viewport.ts'),
        history: await load('/src/state/actions/history.ts'),
        native: await load('/src/io/native.ts'),
        registry: await load('/src/tools/registry.ts'),
        store: await load('/src/state/store.ts'),
        viewport: await load('/src/app/canvas/viewportState.ts'),
      };
      const hooks: TestWindow['__m902'] = { ...modules, answers: [], requests: [] };
      (window as unknown as TestWindow).__m902 = hooks;
      modules.native.resetVirtualFileSystem();
      modules.native.setDialogResponder((request) => {
        hooks.requests.push(request);
        return hooks.answers.shift() ?? null;
      });

      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          pixels.set([(x * 19) % 256, (y * 31) % 256, (x * y + 80) % 256, 255], i);
        }
      }
      await modules.native.writeFileAtomic(path, modules.codec.encodePng(pixels, width, height));
    },
    { path: FIXTURE_PATH, width: WIDTH, height: HEIGHT },
  );
}

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m902.answers.push(answer);
  }, path);
}

async function runMenuItem(page: Page, menu: string, item: RegExp) {
  await page.getByRole('menubar').getByRole('menuitem', { name: menu, exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

async function waitForFile(page: Page, path: string) {
  await expect
    .poll(() =>
      page.evaluate(async (candidate) => {
        try {
          await (window as unknown as TestWindow).__m902.native.readFile(candidate);
          return true;
        } catch {
          return false;
        }
      }, path),
    )
    .toBe(true);
}

async function clientPoint(page: Page, x: number, y: number) {
  return page.evaluate(
    ({ x: px, y: py }) => {
      const m = (window as unknown as TestWindow).__m902;
      const state = m.store.getAppStore().getState();
      const docId = state.activeDocumentId;
      if (docId === null) throw new Error('expected an active document');
      const rect = document.querySelector('[data-slot="canvas-surface"]')!.getBoundingClientRect();
      const point = m.geometry.docToScreen(m.viewport.getViewport(docId)!, { x: px, y: py });
      return { x: rect.left + point.x, y: rect.top + point.y };
    },
    { x, y },
  );
}

async function activeLayerBytes(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m902;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId ?? ''];
    if (!entry) throw new Error('expected an active document');
    const layer = entry.doc.layers.find((candidate) => candidate.id === entry.doc.activeLayerId);
    if (layer?.kind !== 'pixel') throw new Error('expected an active pixel layer');
    return Array.from(state.bufferStore.get(layer.buffer)!);
  });
}

async function assertNoRemoteNetwork(page: Page, observed: NetworkObservation[]) {
  const apiCalls = await page.evaluate(() => (window as unknown as TestWindow).__m902NetworkCalls);
  const combined = [
    ...observed,
    ...apiCalls.map(({ api, url }) => ({ source: `api:${api}`, url })),
  ];
  const remote = combined.filter(({ url }) => !isLocalNetworkUrl(url));
  expect(combined.length).toBeGreaterThan(0);
  expect(remote).toEqual([]);
}

test('an editing workflow makes only loopback, data and blob requests', async ({ page }) => {
  const observed = await startMonitoredApp(page);
  await installFileHooks(page);

  // File > Open reads a PNG through the in-memory browser fallback.
  await answerNextDialog(page, FIXTURE_PATH);
  await runMenuItem(page, 'File', /^Open/);
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(page.getByRole('tab').first()).toContainText('offline-source');
  await expect(page.locator('[data-slot="canvas-surface"]')).toBeVisible();

  // Paint one real brush stroke through the canvas.
  const beforeStroke = await activeLayerBytes(page);
  await page
    .getByRole('toolbar', { name: 'Tools' })
    .getByRole('button', { name: 'Brush', exact: true })
    .click();
  await page.evaluate(() => {
    (window as unknown as TestWindow).__m902.registry.setToolOption('brush', 'size', 8);
  });
  const start = await clientPoint(page, 8, 10);
  const end = await clientPoint(page, 40, 27);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
  await page.evaluate(async () => {
    await (window as unknown as TestWindow).__m902.history.historySettled();
  });
  expect(await activeLayerBytes(page)).not.toEqual(beforeStroke);

  // Exercise menu commands beyond file IO.
  await runMenuItem(page, 'Select', /^All/);
  await runMenuItem(page, 'Select', /^Deselect/);

  // Save the project and export a flattened PNG, both through the in-memory file system.
  await answerNextDialog(page, PROJECT_PATH);
  await runMenuItem(page, 'File', /^Save(?! As)/);
  await waitForFile(page, PROJECT_PATH);

  await runMenuItem(page, 'File', /^Export/);
  const exportDialog = page.getByRole('dialog');
  await expect(exportDialog.getByRole('heading')).toHaveText('Export');
  await answerNextDialog(page, EXPORT_PATH);
  await exportDialog.getByRole('button', { name: 'Export…' }).click();
  await expect(exportDialog).toHaveCount(0);
  await waitForFile(page, EXPORT_PATH);

  // Font loading is asynchronous; waiting for it closes the last legitimate source of lazy
  // localhost requests before the final accounting.
  await page.evaluate(() => document.fonts.ready);
  await assertNoRemoteNetwork(page, observed);
});

function parseCsp(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const [name, ...sources] = tokens as [string, ...string[]];
    directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

function isLocalCspSource(source: string): boolean {
  if (source.startsWith("'")) return true;
  const scheme = source.toLowerCase();
  if (scheme === 'data:' || scheme === 'blob:' || scheme === 'ipc:') return true;
  try {
    return isLoopbackHostname(new URL(source).hostname);
  } catch {
    return false;
  }
}

test('the Tauri CSP contains no remote origins', async ({ page }) => {
  await startMonitoredApp(page);
  const config = await page.evaluate(async () => {
    const response = await fetch('/src-tauri/tauri.conf.json');
    if (!response.ok) throw new Error(`could not read tauri.conf.json: ${response.status}`);
    return (await response.json()) as {
      app?: { security?: { csp?: unknown } };
    };
  });

  expect(typeof config.app?.security?.csp).toBe('string');
  if (typeof config.app?.security?.csp !== 'string') {
    throw new Error('expected app.security.csp in tauri.conf.json to be a string');
  }
  const directives = parseCsp(config.app.security.csp);
  expect(directives.size).toBeGreaterThan(0);

  const remoteSources: { directive: string; source: string }[] = [];
  for (const [directive, sources] of directives) {
    for (const source of sources) {
      if (!isLocalCspSource(source)) remoteSources.push({ directive, source });
    }
  }
  expect(remoteSources).toEqual([]);

  // These are the network-capable or subresource directives called out by the offline contract.
  // Asserting them by name prevents a future `https:` escape hatch from hiding in a broad parser.
  for (const directive of [
    'connect-src',
    'img-src',
    'font-src',
    'style-src',
    'script-src',
    'worker-src',
  ]) {
    const sources = directives.get(directive) ?? [];
    expect(sources.filter((source) => source.toLowerCase().startsWith('https:'))).toEqual([]);
  }
});

test('the offline network classifier rejects remote and accepts loopback URLs', () => {
  for (const url of [
    'https://example.com/pixel.gif',
    'http://203.0.113.10/telemetry',
    'ws://example.com/socket',
    '//cdn.example.com/lib.js',
  ]) {
    expect(isLocalNetworkUrl(url)).toBe(false);
  }
  for (const url of [
    'http://localhost:1432/src/main.tsx',
    'http://127.0.0.1:1432/font.woff2',
    'http://ipc.localhost/tauri',
    'ws://localhost:1432/',
    'data:image/png;base64,AAAA',
    'blob:http://localhost:1432/00000000-0000-0000-0000-000000000000',
  ]) {
    expect(isLocalNetworkUrl(url)).toBe(true);
  }
});
