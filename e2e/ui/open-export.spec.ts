import { expect, test, type Page } from '@playwright/test';

// File > Open and File > Export through the browser fallback of the native bridge: dialogs are
// answered by `setDialogResponder` and files live in the in-memory virtual file system. Vite
// serves the app and these imports from the same module instances, so both see one store and
// one file system.

interface Modules {
  native: typeof import('../../src/io/native.ts');
  codec: typeof import('../../src/io/imageCodec.ts');
  ppi: typeof import('../../src/io/ppiMetadata.ts');
  store: typeof import('../../src/state/store.ts');
  reference: typeof import('../../src/core/compositing/reference.ts');
  renderer: typeof import('../../src/render/renderer.ts');
  viewport: typeof import('../../src/app/canvas/viewportState.ts');
}

interface TestWindow {
  __m303: Modules & {
    /** Paths the next dialogs answer with, in order; `null` cancels. Empty queue cancels. */
    answers: (string | null)[];
    requests: { kind: string; defaultPath?: string; filters: unknown }[];
  };
}

const FIXTURE_PATH = '/virtual/pictures/fixture.png';
const FIXTURE_WIDTH = 40;
const FIXTURE_HEIGHT = 24;
const FIXTURE_PPI = 144;

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.evaluate(
    async ({ path, width, height, ppi }) => {
      const load = async <T>(url: string) => (await import(url)) as T;
      const modules: Modules = {
        native: await load('/src/io/native.ts'),
        codec: await load('/src/io/imageCodec.ts'),
        ppi: await load('/src/io/ppiMetadata.ts'),
        store: await load('/src/state/store.ts'),
        reference: await load('/src/core/compositing/reference.ts'),
        renderer: await load('/src/render/renderer.ts'),
        viewport: await load('/src/app/canvas/viewportState.ts'),
      };
      const hooks: TestWindow['__m303'] = { ...modules, answers: [], requests: [] };
      (window as unknown as TestWindow).__m303 = hooks;
      modules.native.setDialogResponder((request) => {
        hooks.requests.push(request);
        return hooks.answers.shift() ?? null;
      });

      // Fixture: left half opaque, right half covering every alpha of interest.
      const alphas = [0, 1, 2, 127, 128, 200, 254, 255];
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          const alpha = x < width / 2 ? 255 : (alphas[(x + y) % alphas.length] ?? 255);
          pixels.set(
            [(x * 37 + y * 11) % 256, (x * 7 + y * 91) % 256, (255 - x * y) & 255, alpha],
            i,
          );
        }
      }
      const png = modules.ppi.setPngPpi(modules.codec.encodePng(pixels, width, height), ppi);
      await modules.native.writeFileAtomic(path, png);
    },
    { path: FIXTURE_PATH, width: FIXTURE_WIDTH, height: FIXTURE_HEIGHT, ppi: FIXTURE_PPI },
  );
});

const dialog = (page: Page) => page.getByRole('dialog');
const topMenu = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });

async function answerNextDialog(page: Page, path: string | null) {
  await page.evaluate((answer) => {
    (window as unknown as TestWindow).__m303.answers.push(answer);
  }, path);
}

async function dialogRequests(page: Page) {
  return page.evaluate(() => (window as unknown as TestWindow).__m303.requests);
}

async function storeSummary(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as TestWindow).__m303.store.getAppStore().getState();
    return {
      order: [...state.documentOrder],
      active: state.activeDocumentId,
      buffers: state.bufferStore.size,
      dialog: state.dialog?.id ?? null,
    };
  });
}

async function pressShortcut(page: Page, keys: string) {
  await page.locator('body').click({ position: { x: 640, y: 400 } });
  await page.keyboard.press(keys);
}

/** File > Open on the fixture; resolves once its document is active. */
async function openFixture(page: Page) {
  await answerNextDialog(page, FIXTURE_PATH);
  await pressShortcut(page, 'Control+O');
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(page.getByRole('tab').first()).toContainText('fixture');
}

async function waitForFile(page: Page, path: string) {
  await expect
    .poll(() =>
      page.evaluate(async (p) => {
        try {
          await (window as unknown as TestWindow).__m303.native.readFile(p);
          return true;
        } catch {
          return false;
        }
      }, path),
    )
    .toBe(true);
}

test('the File menu lists Open and Export with their shortcuts', async ({ page }) => {
  await topMenu(page, 'File').click();
  const open = page.getByRole('menuitem', { name: /^Open/ });
  const exportItem = page.getByRole('menuitem', { name: /^Export/ });
  await expect(open).toContainText('Ctrl+O');
  await expect(exportItem).toContainText('Ctrl+Shift+E');
  // Export needs a document.
  await expect(exportItem).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await pressShortcut(page, 'Control+Shift+E');
  await expect(dialog(page)).toHaveCount(0);
});

test('opens a PNG as a single-layer document with identical pixels and its PPI', async ({
  page,
}) => {
  await openFixture(page);
  const requests = await dialogRequests(page);
  expect(requests).toEqual([
    {
      kind: 'open',
      multiple: false,
      filters: [
        { name: 'Images and projects', extensions: ['png', 'jpg', 'jpeg', 'webp', 'pvs'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
        { name: 'PV Station project', extensions: ['pvs'] },
      ],
    },
  ]);

  const result = await page.evaluate(async (path) => {
    const m = (window as unknown as TestWindow).__m303;
    const state = m.store.getAppStore().getState();
    const entry = state.documents[state.activeDocumentId ?? '']!;
    const { doc } = entry;
    const layer = doc.layers[0]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    const expected = await m.codec.decodeImage(await m.native.readFile(path));
    const actual = state.bufferStore.get(layer.buffer)!;
    let differing = 0;
    for (let i = 0; i < expected.pixels.length; i++) {
      if (expected.pixels[i] !== actual[i]) differing++;
    }
    return {
      doc: [doc.name, doc.width, doc.height, doc.ppi],
      layers: doc.layers.length,
      layer: [layer.name, layer.width, layer.height, layer.offsetX, layer.offsetY],
      dirty: entry.dirty,
      length: [expected.pixels.length, actual.length],
      differing,
    };
  }, FIXTURE_PATH);

  expect(result.doc).toEqual(['fixture', FIXTURE_WIDTH, FIXTURE_HEIGHT, FIXTURE_PPI]);
  expect(result.layers).toBe(1);
  expect(result.layer).toEqual(['fixture', FIXTURE_WIDTH, FIXTURE_HEIGHT, 0, 0]);
  expect(result.dirty).toBe(false);
  expect(result.length).toEqual([
    FIXTURE_WIDTH * FIXTURE_HEIGHT * 4,
    FIXTURE_WIDTH * FIXTURE_HEIGHT * 4,
  ]);
  expect(result.differing).toBe(0);
});

test('exported PNG equals the CPU composite exactly, the on-screen composite within 1/255, and carries the PPI', async ({
  page,
}) => {
  const path = 'C:\\写真\\書き出し 100%\\合成.png';
  await openFixture(page);

  // Add a half-opacity Multiply layer over part of the image, then draw the canvas and read it
  // back in the same task (the canvas keeps no drawing buffer between frames).
  const onScreen = await page.evaluate(() => {
    const m = (window as unknown as TestWindow).__m303;
    const store = m.store.getAppStore();
    const state = store.getState();
    const id = state.activeDocumentId!;
    const entry = state.documents[id]!;
    const [w, h] = [20, 12];
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) pixels.set([(i * 13) % 256, 200, (i * 29) % 256, 255], i * 4);
    state.bufferStore.set('m303-top', pixels);
    const top = {
      id: 'm303-top-layer',
      kind: 'pixel' as const,
      name: 'Top',
      visible: true,
      locked: false,
      opacity: 0.5,
      mask: null,
      clipped: false,
      blendMode: 'multiply' as const,
      buffer: 'm303-top',
      width: w,
      height: h,
      offsetX: 10,
      offsetY: 6,
    };
    const doc = { ...entry.doc, layers: [...entry.doc.layers, top] };
    store.setState({ documents: { ...state.documents, [id]: { ...entry, doc } } });

    const probe = window.__pvCanvas!;
    probe.flush();
    const { canvas } = probe;
    const gl = canvas.getContext('webgl2')!;
    const readback = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, readback);
    const view = m.viewport.getViewport(id)!;
    // Document pixels as drawn (rows top to bottom; readPixels rows are bottom-up).
    const drawn: number[] = [];
    for (let y = 0; y < doc.height; y++) {
      for (let x = 0; x < doc.width; x++) {
        const offset = ((canvas.height - 1 - (view.panY + y)) * canvas.width + view.panX + x) * 4;
        drawn.push(...readback.subarray(offset, offset + 4));
      }
    }
    return { zoom: view.zoom, dpr: window.devicePixelRatio, drawn };
  });
  expect([onScreen.zoom, onScreen.dpr]).toEqual([1, 1]);

  await pressShortcut(page, 'Control+Shift+E');
  await expect(dialog(page).getByRole('heading')).toHaveText('Export');
  await expect(page.getByTestId('export-size')).toHaveText(
    `${FIXTURE_WIDTH} × ${FIXTURE_HEIGHT} PX // ${FIXTURE_PPI} PPI`,
  );
  await expect(dialog(page).getByRole('button', { name: 'PNG' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(dialog(page).getByRole('spinbutton', { name: 'Quality' })).toBeDisabled();
  await answerNextDialog(page, path);
  await dialog(page).getByRole('button', { name: 'Export…' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await waitForFile(page, path);

  const requests = await dialogRequests(page);
  expect(requests[1]).toEqual({
    kind: 'save',
    defaultPath: 'fixture.png',
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  });

  const input = { drawn: onScreen.drawn, path };
  const result = await page.evaluate(async ({ drawn, path }) => {
    const m = (window as unknown as TestWindow).__m303;
    const state = m.store.getAppStore().getState();
    const { doc } = state.documents[state.activeDocumentId!]!;
    const bytes = await m.native.readFile(path);
    const exported = (await m.codec.decodeImage(bytes)).pixels;
    const cpu = m.reference.compositeDocument(doc, state.bufferStore).toStraightRgba8();

    const renderer = new m.renderer.Renderer({ passes: [] });
    renderer.attach(document.createElement('canvas'));
    renderer.setDocument(doc, state.bufferStore);
    const gpu = renderer.readComposite();
    renderer.dispose();

    let cpuDiffering = 0;
    let gpuWorst = 0;
    let screenWorst = 0;
    let screenCompared = 0;
    for (let i = 0; i < cpu.length; i++) {
      if (exported[i] !== cpu[i]) cpuDiffering++;
      gpuWorst = Math.max(gpuWorst, Math.abs((exported[i] ?? 0) - (gpu[i] ?? 0)));
    }
    // The canvas shows transparency over a checkerboard: compare where the composite is opaque.
    for (let i = 0; i < cpu.length; i += 4) {
      if (exported[i + 3] !== 255) continue;
      screenCompared++;
      for (let k = 0; k < 3; k++) {
        screenWorst = Math.max(screenWorst, Math.abs((exported[i + k] ?? 0) - (drawn[i + k] ?? 0)));
      }
    }
    return {
      length: [exported.length, cpu.length],
      cpuDiffering,
      gpuWorst,
      screenWorst,
      screenCompared,
      ppi: m.ppi.getPngPpi(bytes),
      partialAlpha: [...exported].some((value, i) => i % 4 === 3 && value > 0 && value < 255),
    };
  }, input);

  expect(result.length[0]).toBe(result.length[1]);
  expect(result.cpuDiffering).toBe(0);
  expect(result.gpuWorst).toBeLessThanOrEqual(1);
  expect(result.screenCompared).toBeGreaterThanOrEqual((FIXTURE_WIDTH / 2) * FIXTURE_HEIGHT);
  expect(result.screenWorst).toBeLessThanOrEqual(1);
  expect(result.ppi).toBe(FIXTURE_PPI);
  expect(result.partialAlpha).toBe(true);
});

test('JPEG export has no alpha, is flattened on white and carries the PPI', async ({ page }) => {
  const folder = ['\\\\?\\C:\\写真', ...Array(5).fill('長いフォルダー'.repeat(8))].join('\\');
  const picked = folder + '\\合成 画像';
  const path = picked + '.jpg';
  expect(path.length).toBeGreaterThan(260);
  await openFixture(page);
  await topMenu(page, 'File').click();
  await page.getByRole('menuitem', { name: /^Export/ }).click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('button', { name: 'JPEG' }).click();
  await expect(dialog(page)).toContainText('ALPHA ON WHITE');
  const quality = dialog(page).getByRole('spinbutton', { name: 'Quality' });
  await expect(quality).toBeEnabled();
  await expect(quality).toHaveValue('90');
  // A path without an extension gets the format's one.
  await quality.fill('80');
  await quality.press('Enter');
  await expect(quality).toHaveValue('80');
  await answerNextDialog(page, picked);
  await dialog(page).getByRole('button', { name: 'Export…' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await waitForFile(page, path);

  const requests = await dialogRequests(page);
  expect(requests[1]).toEqual({
    kind: 'save',
    defaultPath: 'fixture.jpg',
    filters: [{ name: 'JPEG image', extensions: ['jpg', 'jpeg'] }],
  });

  const result = await page.evaluate(async (path) => {
    const m = (window as unknown as TestWindow).__m303;
    const state = m.store.getAppStore().getState();
    const { doc } = state.documents[state.activeDocumentId!]!;
    const bytes = await m.native.readFile(path);
    const decoded = await m.codec.decodeImage(bytes);
    // Same pipeline by hand: CPU composite, flattened on white by the encoder, quality 80.
    const composite = m.reference.compositeDocument(doc, state.bufferStore).toStraightRgba8();
    const reference = await m.codec.decodeImage(
      await m.codec.encodeJpeg(composite, doc.width, doc.height, 0.8),
    );
    let opaque = true;
    let differing = 0;
    for (let i = 0; i < decoded.pixels.length; i++) {
      if (i % 4 === 3 && decoded.pixels[i] !== 255) opaque = false;
      if (decoded.pixels[i] !== reference.pixels[i]) differing++;
    }
    return {
      mime: m.codec.sniffImageMime(bytes),
      size: [decoded.width, decoded.height],
      opaque,
      differing,
      ppi: m.ppi.getJpegPpi(bytes),
    };
  }, path);

  expect(result.mime).toBe('image/jpeg');
  expect(result.size).toEqual([FIXTURE_WIDTH, FIXTURE_HEIGHT]);
  expect(result.opaque).toBe(true);
  expect(result.differing).toBe(0);
  expect(result.ppi).toBe(FIXTURE_PPI);
});

test('a denied export shows the Unicode file name and keeps the document and folder contents', async ({
  page,
}) => {
  const path = '/virtual/書き出し/合成.png';
  const original = [0, 1, 255, 2];
  await openFixture(page);
  const before = await storeSummary(page);
  // An existing directory is a deterministic write failure in the browser fallback.
  await page.evaluate(
    async ({ path, original }) => {
      const m = (window as unknown as TestWindow).__m303;
      await m.native.writeFileAtomic(path + '/inner.txt', new Uint8Array(original));
    },
    { path, original },
  );

  await pressShortcut(page, 'Control+Shift+E');
  await answerNextDialog(page, path);
  await dialog(page).getByRole('button', { name: 'Export…' }).click();
  await expect(dialog(page).getByRole('heading')).toHaveText('CANNOT EXPORT "合成.png"');
  await expect(dialog(page)).toContainText('Access to the file was denied.');
  await dialog(page).getByRole('button', { name: 'OK' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await storeSummary(page)).toEqual(before);
  expect(
    await page.evaluate(async (path) => {
      const native = (window as unknown as TestWindow).__m303.native;
      return {
        entries: await native.listDir(path),
        contents: Array.from(await native.readFile(path + '/inner.txt')),
      };
    }, path),
  ).toEqual({ entries: ['inner.txt'], contents: original });
});

test('a corrupt file shows an error naming the file and changes nothing', async ({ page }) => {
  await openFixture(page);
  await page.evaluate(async () => {
    const m = (window as unknown as TestWindow).__m303;
    await m.native.writeFileAtomic(
      '/virtual/pictures/corrupt-Photo.png',
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    );
  });
  const before = await storeSummary(page);

  await answerNextDialog(page, '/virtual/pictures/corrupt-Photo.png');
  await pressShortcut(page, 'Control+O');
  const heading = dialog(page).getByRole('heading');
  await expect(heading).toHaveText('CANNOT OPEN "corrupt-Photo.png"');
  // The label is uppercased by CSS; the file name keeps its real case on screen.
  expect(await heading.evaluate((el) => (el as HTMLElement).innerText)).toBe(
    'CANNOT OPEN "corrupt-Photo.png"',
  );
  const name = heading.locator('.dialog__name');
  await expect(name).toHaveText('corrupt-Photo.png');
  await expect(name).toHaveCSS('text-transform', 'none');
  // Tracking 0: Chromium reports a zero letter-spacing as `normal`.
  await expect(name).toHaveCSS('letter-spacing', 'normal');
  await expect(dialog(page)).toContainText('The image data is damaged or incomplete.');
  await expect(dialog(page)).not.toContainText('/virtual');
  expect({ ...(await storeSummary(page)), dialog: null }).toEqual(before);

  await dialog(page).getByRole('button', { name: 'OK' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await storeSummary(page)).toEqual(before);
  await expect(page.getByRole('tab')).toHaveCount(1);
});

test('cancelled dialogs change nothing', async ({ page }) => {
  await pressShortcut(page, 'Control+O');
  await expect.poll(async () => (await dialogRequests(page)).length).toBe(1);
  expect(await storeSummary(page)).toEqual({ order: [], active: null, buffers: 0, dialog: null });

  await openFixture(page);
  await pressShortcut(page, 'Control+Shift+E');
  await dialog(page).getByRole('button', { name: 'Export…' }).click();
  await expect.poll(async () => (await dialogRequests(page)).length).toBe(3);
  await expect(dialog(page)).toHaveCount(0);
  const files = await page.evaluate(() =>
    (window as unknown as TestWindow).__m303.native.listDir('/virtual/pictures'),
  );
  expect(files).toEqual(['fixture.png']);
});
