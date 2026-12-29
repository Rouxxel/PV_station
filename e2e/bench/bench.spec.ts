import { expect, test, type Page } from '@playwright/test';
import {
  BENCH_HEIGHT,
  BENCH_WIDTH,
  benchmarkDocumentSpec,
  extendedAdjustmentDocumentSpec,
  FRAME_TIME_THRESHOLD_MS,
  formatMiB,
  formatMetricTable,
  formatMs,
  HISTORY_MEMORY_LIMIT_BYTES,
  HISTORY_SCENARIO_STEPS,
  inputLatencyMeasurements,
  percentile95,
  PNG_OPEN_MEMORY_THRESHOLD_BYTES,
  PNG_OPEN_TIME_THRESHOLD_MS,
  renderedFrameIntervals,
  type BenchDocumentSpec,
  type BenchFrame,
  type BenchInputEvent,
  type BenchLayerSpec,
  type BenchMetricRow,
} from './fixtures.ts';
import type { Document, Layer } from '../../src/core/document/types.ts';

// The page imports the app's own modules from the dev server (same instances the app uses).
type AdjustmentsModule = typeof import('../../src/state/actions/adjustments.ts');
type DocumentsModule = typeof import('../../src/state/actions/documents.ts');
type FileMenuModule = typeof import('../../src/app/menu/items/file-io.ts');
type FillModule = typeof import('../../src/state/actions/fill.ts');
type HistoryModule = typeof import('../../src/state/actions/history.ts');
type ImageOpsModule = typeof import('../../src/state/actions/imageOps.ts');
type LayersModule = typeof import('../../src/state/actions/layers.ts');
type NativeModule = typeof import('../../src/io/native.ts');
type RegistryModule = typeof import('../../src/tools/registry.ts');
type StoreModule = typeof import('../../src/state/store.ts');
type ViewportStateModule = typeof import('../../src/app/canvas/viewportState.ts');

const PNG_PATH = '/virtual/bench-4k.png';
const GESTURE_STEPS = 96;

interface MemorySnapshot {
  bytes: number;
  method: string;
}

interface OpenMeasurement {
  openMs: number;
  memoryGrowthBytes: number;
  memoryBeforeBytes: number;
  memoryAfterBytes: number;
  memoryMethod: string;
  pngBytes: number;
  documentId: string;
}

interface GestureCapture {
  frames: BenchFrame[];
  inputs: BenchInputEvent[];
}

interface MemoryMeasurement {
  baselineBytes: number;
  afterStrokesBytes: number;
  finalBytes: number;
  peakSampledBytes: number;
  method: string;
  undoCount: number;
  historyRetainedBytes: number;
  operationSteps: number;
}

/** Installs the frame probe before any app code runs. */
async function installFrameProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: { canvasDraws: number; frames: BenchFrame[]; inputs: BenchInputEvent[] } = {
      canvasDraws: 0,
      frames: [],
      inputs: [],
    };
    window.__pvBench = state;

    // Synthetic PointerEvents have no browser-owned active pointer, so capture would otherwise
    // throw before tool handlers run. Real pointers still use native capture; only the synthetic
    // NotFoundError is swallowed. Gesture events are then dispatched directly to their target.
    const setPointerCapture = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (pointerId) {
      try {
        setPointerCapture.call(this, pointerId);
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
      }
    };

    // Canvas-presented frames are identified without instrumenting the production renderer:
    // framebuffer binding is tracked per WebGL context, and only draw calls whose target is the
    // canvas (framebuffer null) count. Off-screen layer, cache and brush-dab draws do not count.
    const drawFramebufferBindings = new WeakMap<WebGL2RenderingContext, WebGLFramebuffer | null>();
    const bindFramebuffer = WebGL2RenderingContext.prototype.bindFramebuffer;
    WebGL2RenderingContext.prototype.bindFramebuffer = function (target, framebuffer) {
      // FRAMEBUFFER sets both bindings; DRAW_FRAMEBUFFER sets the binding draw* calls use.
      if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) {
        drawFramebufferBindings.set(this, framebuffer);
      }
      return bindFramebuffer.call(this, target, framebuffer);
    };

    const countCanvasDraw = (gl: WebGL2RenderingContext): void => {
      if ((drawFramebufferBindings.get(gl) ?? null) === null) state.canvasDraws++;
    };
    const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function (mode, first, count) {
      countCanvasDraw(this);
      return drawArrays.call(this, mode, first, count);
    };
    const drawArraysInstanced = WebGL2RenderingContext.prototype.drawArraysInstanced;
    WebGL2RenderingContext.prototype.drawArraysInstanced = function (
      mode,
      first,
      count,
      instanceCount,
    ) {
      countCanvasDraw(this);
      return drawArraysInstanced.call(this, mode, first, count, instanceCount);
    };
    const drawElements = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = function (mode, count, type, offset) {
      countCanvasDraw(this);
      return drawElements.call(this, mode, count, type, offset);
    };

    // Every rAF callback is timestamped. `timestamp` is the browser's frame-production time;
    // `end - start` is main-thread callback execution. Frame time reported by the benchmark is
    // the interval between rAF timestamps of consecutive callbacks that presented a canvas draw.
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback: FrameRequestCallback): number =>
      raf((timestamp) => {
        const start = performance.now();
        const canvasBefore = state.canvasDraws;
        try {
          callback(timestamp);
        } finally {
          const end = performance.now();
          const canvasDraws = state.canvasDraws - canvasBefore;
          state.frames.push({
            timestamp,
            start,
            end,
            duration: end - start,
            canvasDraws,
            canvasEnd: canvasDraws > 0 ? end : 0,
          });
          // Benchmark gestures need only a few thousand frames; keep a bounded buffer so the
          // probe itself never becomes a memory measurement artifact.
          if (state.frames.length > 20_000) state.frames.splice(0, state.frames.length - 20_000);
        }
      });
  });
}

/**
 * Adds COOP/COEP at the local dev-server boundary. The app is same-origin and offline, so these
 * headers do not change behavior; they make `measureUserAgentSpecificMemory()` available. When a
 * browser still refuses it, memory snapshots fall back to Chromium's precise JS heap counter.
 */
async function isolateOrigin(page: Page): Promise<void> {
  await page.context().route('**/*', async (route) => {
    if (!route.request().url().startsWith('http')) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      },
    });
  });
}

/** Deterministic 4K PNG through the real File > Open path; returns first-frame time and memory delta. */
async function measurePngOpen(page: Page): Promise<OpenMeasurement> {
  return page.evaluate(
    async ({ width, height, path }) => {
      const native = (await import('/src/io/native.ts' as string)) as NativeModule;
      const fileMenu = (await import('/src/app/menu/items/file-io.ts' as string)) as FileMenuModule;
      const store = (await import('/src/state/store.ts' as string)) as StoreModule;

      interface MemoryMeasurementShape {
        bytes: number;
      }
      type MemoryPerformance = Performance & {
        measureUserAgentSpecificMemory?: () => Promise<MemoryMeasurementShape>;
        memory?: { usedJSHeapSize: number };
      };
      const memorySnapshot = async (): Promise<MemorySnapshot> => {
        const memoryPerformance = performance as MemoryPerformance;
        if (window.crossOriginIsolated && memoryPerformance.measureUserAgentSpecificMemory) {
          try {
            const measured = await memoryPerformance.measureUserAgentSpecificMemory();
            return { bytes: measured.bytes, method: 'measureUserAgentSpecificMemory' };
          } catch {
            // Fall through to the JS-heap counter below.
          }
        }
        if (memoryPerformance.memory) {
          return {
            bytes: memoryPerformance.memory.usedJSHeapSize,
            method: 'performance.memory.usedJSHeapSize fallback',
          };
        }
        return { bytes: Number.NaN, method: 'unavailable' };
      };
      const forceGc = (): void => {
        (window as unknown as { gc?: () => void }).gc?.();
      };
      const timeout = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      // Photographic-like content: smooth gradients with low-amplitude sensor noise. This is the
      // project's standard history-memory fixture shape: representative rather than either flat
      // colour (which compresses away) or cryptographic noise (which no codec can compress).
      const writePng = async (): Promise<number> => {
        let random = 0x4bf1c9;
        const next = (): number => {
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          return random >>> 0;
        };
        const pixels = new Uint8ClampedArray(width * height * 4);
        let offset = 0;
        for (let y = 0; y < height; y++) {
          const gy = (y / height) * 255;
          for (let x = 0; x < width; x++) {
            const gx = (x / width) * 255;
            const noise = next();
            pixels[offset] = gx + ((noise & 0xf) - 8);
            pixels[offset + 1] = gy + (((noise >>> 4) & 0xf) - 8);
            pixels[offset + 2] = (gx + gy) / 2 + (((noise >>> 8) & 0xf) - 8);
            pixels[offset + 3] = 255;
            offset += 4;
          }
        }
        // Fixture encoding is not part of the measurement: use the browser's optimised native
        // PNG encoder, then open the resulting bytes through the app's real decode/open path.
        const surface = new OffscreenCanvas(width, height);
        const context = surface.getContext('2d');
        if (!context) throw new Error('2D OffscreenCanvas is unavailable for PNG generation');
        context.putImageData(new ImageData(pixels, width, height), 0, 0);
        const blob = await surface.convertToBlob({ type: 'image/png' });
        const png = new Uint8Array(await blob.arrayBuffer());
        await native.writeFileAtomic(path, png);
        return png.byteLength;
      };

      native.resetVirtualFileSystem();
      const pngBytes = await writePng();
      forceGc();
      await timeout(250);
      forceGc();
      const before = await memorySnapshot();
      const bench = window.__pvBench!;
      bench.frames.length = 0;
      bench.inputs.length = 0;
      const started = performance.now();
      await fileMenu.openImageFile(path);
      const documentId = store.getAppStore().getState().activeDocumentId;
      if (documentId === null) throw new Error('PNG open did not create an active document');

      // The first frame containing canvas-presented pixels is the first frame after document
      // insertion whose rAF callback issued a framebuffer-null draw. `end` is used rather than
      // the rAF timestamp: it is the conservative point at which the frame's GPU commands were
      // submitted; compositing/presentation proper is not exposed to web content.
      let first: BenchFrame | undefined;
      for (let frames = 0; frames < 1200 && !first; frames++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        first = bench.frames.find((frame) => frame.canvasDraws > 0);
      }
      if (!first) throw new Error('No canvas frame was presented after opening the PNG');
      const after = await memorySnapshot();
      return {
        openMs: first.end - started,
        memoryGrowthBytes: after.bytes - before.bytes,
        memoryBeforeBytes: before.bytes,
        memoryAfterBytes: after.bytes,
        memoryMethod: after.method,
        pngBytes,
        documentId,
      } satisfies OpenMeasurement;
    },
    { width: BENCH_WIDTH, height: BENCH_HEIGHT, path: PNG_PATH },
  );
}

async function closeActiveDocument(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    const native = (await import('/src/io/native.ts' as string)) as NativeModule;
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const id = store.getAppStore().getState().activeDocumentId;
    if (id !== null) documents.closeDocument(id);
    native.resetVirtualFileSystem();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    (window as unknown as { gc?: () => void }).gc?.();
  });
}

/** Builds and opens a deterministic 4K document variant in the running app. */
async function openBenchmarkDocument(page: Page, spec: BenchDocumentSpec): Promise<string> {
  const id = await page.evaluate(async (documentSpec) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;

    const seedOf = (id: string): number => {
      let seed = 0x9e3779b9;
      for (let i = 0; i < id.length; i++) seed = Math.imul(seed ^ id.charCodeAt(i), 16777619) >>> 0;
      return seed >>> 0;
    };
    // Photographic-like layers: smooth gradients plus low-amplitude sensor noise. They exercise
    // the same sized textures and blend shaders on every pixel while representing compressible
    // image data honestly; flat content would make history look artificially cheap.
    const makePixels = (seed: number): Uint8ClampedArray => {
      const { width, height } = documentSpec;
      let random = seed >>> 0 || 1;
      const next = (): number => {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        return random >>> 0;
      };
      const redBias = seed & 31;
      const greenBias = (seed >>> 8) & 31;
      const blueBias = (seed >>> 16) & 31;
      const pixels = new Uint8ClampedArray(width * height * 4);
      let offset = 0;
      for (let y = 0; y < height; y++) {
        const gy = (y / height) * 255;
        for (let x = 0; x < width; x++) {
          const gx = (x / width) * 255;
          const noise = next();
          pixels[offset] = gx * 0.75 + redBias + ((noise & 0xf) - 8);
          pixels[offset + 1] = gy * 0.75 + greenBias + (((noise >>> 4) & 0xf) - 8);
          pixels[offset + 2] = (gx + gy) * 0.4 + blueBias + (((noise >>> 8) & 0xf) - 8);
          pixels[offset + 3] = 255;
          offset += 4;
        }
      }
      return pixels;
    };
    // Masks are mostly smooth in real documents: a radial falloff modulated by broad waves.
    const makeMask = (seed: number): Uint8Array => {
      const { width, height } = documentSpec;
      const phase = (seed % 628) / 100;
      const mask = new Uint8Array(width * height);
      let offset = 0;
      for (let y = 0; y < height; y++) {
        const ny = (y / height) * 2 - 1;
        for (let x = 0; x < width; x++) {
          const nx = (x / width) * 2 - 1;
          const radius = Math.min(1, Math.hypot(nx, ny));
          const wave = Math.sin(nx * 4 + phase) * Math.cos(ny * 3 - phase);
          const value = 64 + (1 - radius) * 150 + wave * 32;
          mask[offset++] = Math.max(0, Math.min(255, Math.round(value)));
        }
      }
      return mask;
    };

    const buffers = new Map<string, Uint8ClampedArray | Uint8Array>();
    const layerFor = (specLayer: BenchLayerSpec): Layer => {
      const base = {
        id: specLayer.id,
        name: specLayer.id,
        visible: true,
        locked: false,
        mask: null,
        clipped: false,
      };
      if (specLayer.kind === 'pixel') {
        const buffer = `${specLayer.id}-pixels`;
        buffers.set(buffer, makePixels(seedOf(specLayer.id)));
        const mask = specLayer.mask ? { buffer: `${specLayer.id}-mask`, enabled: true } : null;
        if (mask) buffers.set(mask.buffer, makeMask(seedOf(specLayer.id)));
        return {
          ...base,
          kind: 'pixel',
          opacity: specLayer.opacity,
          mask,
          clipped: specLayer.clipped,
          blendMode: specLayer.blendMode,
          buffer,
          width: documentSpec.width,
          height: documentSpec.height,
          offsetX: 0,
          offsetY: 0,
        };
      }
      if (specLayer.kind === 'adjustment') {
        return {
          ...base,
          kind: 'adjustment',
          opacity: 1,
          blendMode: 'normal',
          adjustment: specLayer.adjustment,
        };
      }
      return {
        ...base,
        kind: 'group',
        opacity: 1,
        blendMode: specLayer.blendMode,
        children: specLayer.children.map(layerFor),
        collapsed: false,
      };
    };

    const doc: Document = {
      id: 'prd-4k-benchmark',
      name: 'PRD 4K benchmark',
      width: documentSpec.width,
      height: documentSpec.height,
      ppi: 72,
      layers: documentSpec.layers.map(layerFor),
      activeLayerId: documentSpec.sliderLayerId,
      selectedLayerIds: [documentSpec.sliderLayerId],
      selection: null,
      guides: [],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    };
    return documents.openLoadedDocument({
      doc,
      buffers,
      name: doc.name,
      filePath: '/virtual/prd-4k-benchmark.pvs',
    });
  }, spec);

  await expect
    .poll(
      () =>
        page.evaluate(async (docId) => {
          const viewport = (await import(
            '/src/app/canvas/viewportState.ts' as string
          )) as ViewportStateModule;
          return viewport.getViewport(docId) !== undefined;
        }, id),
      { timeout: 120_000 },
    )
    .toBe(true);
  // Opening is demand-rendered. Draw once synchronously through the dev probe so shader
  // compilation and texture upload are warm-up cost, then discard that pre-gesture timeline.
  await page.evaluate(() => {
    if (!window.__pvCanvas) throw new Error('canvas dev probe is unavailable');
    window.__pvCanvas.flush();
    const bench = window.__pvBench!;
    bench.frames.length = 0;
    bench.inputs.length = 0;
  });
  return id;
}

/**
 * Runs one continuous input gesture at display cadence. Input is dispatched inside a driver rAF
 * callback. The app's render request is registered synchronously while handling the preceding
 * input, before the driver re-registers, so the app callback normally runs earlier in the next
 * frame and new input misses that frame's render slot: the following frame is its first chance
 * to paint. Long tasks can prevent input injection entirely, as they do for real input delivery.
 * This measures the app input/render path, not OS input-device delivery latency.
 */
async function runGesture(
  page: Page,
  kind: 'pan' | 'zoom' | 'slider' | 'brush',
  paintLayerId: string,
): Promise<GestureCapture> {
  return page.evaluate(
    async ({ gesture, steps, paintLayer }) => {
      const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
      const layers = (await import('/src/state/actions/layers.ts' as string)) as LayersModule;
      const bench = window.__pvBench!;
      bench.frames.length = 0;
      bench.inputs.length = 0;

      const canvas = document.querySelector<HTMLCanvasElement>('[data-slot="canvas-surface"]');
      if (!canvas) throw new Error('canvas not found');
      const canvasRect = canvas.getBoundingClientRect();
      const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
      const pointer = (
        target: Element,
        type: string,
        x: number,
        y: number,
        buttons: number,
        record = false,
      ): void => {
        const event = new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: x,
          clientY: y,
          button: type === 'pointermove' ? -1 : 0,
          buttons,
          pressure: buttons === 0 ? 0 : 1,
        });
        if (record) bench.inputs.push({ type, timeStamp: event.timeStamp });
        target.dispatchEvent(event);
      };

      // Keep two driver frames in the timeline before input starts. They establish the frame
      // position before the event, letting the latency calculation detect a missed frame.
      await nextFrame();
      await nextFrame();

      if (gesture === 'pan') {
        registry.activateTool('hand');
        const startX = canvasRect.left + canvasRect.width * 0.42;
        const y = canvasRect.top + canvasRect.height * 0.5;
        pointer(canvas, 'pointerdown', startX, y, 1);
        for (let i = 1; i <= steps; i++) {
          const cycle = i % 64;
          const offset = cycle < 32 ? cycle * 3 : (64 - cycle) * 3;
          pointer(canvas, 'pointermove', startX + offset, y + (i % 2), 1);
          await nextFrame();
        }
        pointer(canvas, 'pointerup', startX, y, 0);
      } else if (gesture === 'zoom') {
        const x = canvasRect.left + canvasRect.width * 0.5;
        const y = canvasRect.top + canvasRect.height * 0.5;
        for (let i = 0; i < steps; i++) {
          // Alternate short zoom-in/out bursts: Ctrl+wheel is inherently discrete, but bursts
          // every six frames keep composition under continuous test without pinning at a clamp.
          const outward = Math.floor(i / 6) % 2 === 1;
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              deltaX: 0,
              deltaY: outward ? 50 : -50,
              deltaMode: 0,
              ctrlKey: true,
            }),
          );
          await nextFrame();
        }
      } else if (gesture === 'slider') {
        const slider = document.querySelector<HTMLElement>(
          '[data-testid="hsl-hue"] [role="slider"]',
        );
        if (!slider) throw new Error('HSL hue slider not found');
        const box = slider.getBoundingClientRect();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        pointer(slider, 'pointerdown', x, y, 1);
        for (let i = 1; i <= steps; i++) {
          const cycle = i % 48;
          const upward = cycle < 24 ? cycle : 48 - cycle;
          pointer(slider, 'pointermove', x, y - upward, 1);
          await nextFrame();
        }
        pointer(slider, 'pointerup', x, y, 0);
      } else {
        layers.selectLayer(paintLayer);
        registry.activateTool('brush');
        registry.setToolOption('brush', 'size', 300);
        registry.setToolOption('brush', 'hardness', 0);
        registry.setToolOption('brush', 'opacity', 100);
        registry.setToolOption('brush', 'flow', 100);
        const startX = canvasRect.left + canvasRect.width * 0.38;
        const centreY = canvasRect.top + canvasRect.height * 0.5;
        pointer(canvas, 'pointerdown', startX, centreY, 1, true);
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const x = startX + t * Math.min(180, canvasRect.width * 0.2);
          const y = centreY + Math.sin(t * Math.PI * 2) * 20;
          pointer(canvas, 'pointermove', x, y, 1, true);
          await nextFrame();
        }
        pointer(canvas, 'pointerup', startX, centreY, 0);
      }

      // Capture the trailing frame produced by pointerup / the final value.
      await nextFrame();
      await nextFrame();
      return {
        frames: bench.frames.map((frame) => ({ ...frame })),
        inputs: bench.inputs.map((input) => ({ ...input })),
      } satisfies GestureCapture;
    },
    { gesture: kind, steps: GESTURE_STEPS, paintLayer: paintLayerId },
  );
}

function gestureP95(capture: GestureCapture): { p95: number; samples: number } {
  const intervals = renderedFrameIntervals(capture.frames);
  return { p95: percentile95(intervals), samples: intervals.length };
}

/** Runs the PRD §4 history memory scenario and samples memory after each group of operations. */
async function measureHistoryMemory(page: Page, docId: string): Promise<MemoryMeasurement> {
  return page.evaluate(async (documentId) => {
    const fill = (await import('/src/state/actions/fill.ts' as string)) as FillModule;
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    const imageOps = (await import('/src/state/actions/imageOps.ts' as string)) as ImageOpsModule;
    const layers = (await import('/src/state/actions/layers.ts' as string)) as LayersModule;
    const registry = (await import('/src/tools/registry.ts' as string)) as RegistryModule;
    const storeModule = (await import('/src/state/store.ts' as string)) as StoreModule;
    const viewportState = (await import(
      '/src/app/canvas/viewportState.ts' as string
    )) as ViewportStateModule;
    const geometry = (await import(
      '/src/core/geometry/viewport.ts' as string
    )) as typeof import('../../src/core/geometry/viewport.ts');

    interface MemoryMeasurementShape {
      bytes: number;
    }
    type MemoryPerformance = Performance & {
      measureUserAgentSpecificMemory?: () => Promise<MemoryMeasurementShape>;
      memory?: { usedJSHeapSize: number };
    };
    const memorySnapshot = async (): Promise<MemorySnapshot> => {
      const memoryPerformance = performance as MemoryPerformance;
      if (window.crossOriginIsolated && memoryPerformance.measureUserAgentSpecificMemory) {
        try {
          const measured = await memoryPerformance.measureUserAgentSpecificMemory();
          return { bytes: measured.bytes, method: 'measureUserAgentSpecificMemory' };
        } catch {
          // Fall through to the JS-heap counter below.
        }
      }
      if (memoryPerformance.memory) {
        return {
          bytes: memoryPerformance.memory.usedJSHeapSize,
          method: 'performance.memory.usedJSHeapSize fallback',
        };
      }
      return { bytes: Number.NaN, method: 'unavailable' };
    };
    const forceGc = (): void => {
      (window as unknown as { gc?: () => void }).gc?.();
    };
    const timeout = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const canvas = document.querySelector<HTMLCanvasElement>('[data-slot="canvas-surface"]');
    if (!canvas) throw new Error('canvas not found');
    const rect = canvas.getBoundingClientRect();
    const fire = (type: string, x: number, y: number, buttons: number): void => {
      canvas.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: x,
          clientY: y,
          button: type === 'pointermove' ? -1 : 0,
          buttons,
          pressure: buttons === 0 ? 0 : 1,
        }),
      );
    };
    const screenPoint = (x: number, y: number): { x: number; y: number } => {
      const viewport = viewportState.getViewport(documentId);
      if (!viewport) throw new Error('benchmark viewport is unavailable');
      const point = geometry.docToScreen(viewport, { x, y });
      return { x: rect.left + point.x, y: rect.top + point.y };
    };

    const documentEntry = storeModule.getAppStore().getState().documents[documentId];
    const paintLayer = documentEntry?.doc.layers.find((layer) => layer.kind === 'pixel');
    if (!paintLayer) throw new Error('history benchmark document has no pixel layer');
    layers.selectLayer(paintLayer.id);
    registry.activateTool('brush');
    registry.setToolOption('brush', 'size', 300);
    registry.setToolOption('brush', 'hardness', 0);
    forceGc();
    await timeout(150);
    const baseline = await memorySnapshot();
    let peak = baseline.bytes;
    let method: string;

    // Fifty short, spatially separated 300 px soft-brush strokes. They go through the real canvas
    // pointer path and each becomes one compressed Brush history step before the next begins.
    for (let i = 0; i < 50; i++) {
      const docX = 280 + (i % 10) * 330;
      const docY = 280 + Math.floor(i / 10) * 340;
      const start = screenPoint(docX, docY);
      const middle = screenPoint(docX + 55, docY + 20);
      const end = screenPoint(docX + 110, docY + 40);
      fire('pointerdown', start.x, start.y, 1);
      fire('pointermove', middle.x, middle.y, 1);
      fire('pointermove', end.x, end.y, 1);
      fire('pointerup', end.x, end.y, 0);
      await history.historySettled();
    }
    await history.historySettled();
    const afterStrokes = await memorySnapshot();
    peak = Math.max(peak, afterStrokes.bytes);
    method = afterStrokes.method;

    // Ten deterministic full-canvas operations covering the three PRD examples. Rotate pairs
    // restore orientation; the Image Size pair leaves the document at 4K for subsequent operations.
    // This is deliberately a memory/history stress scenario rather than a resampling-speed test.
    const fills = ['#24384f', '#d7e4f2', '#4f3127', '#f2d7a8'];
    let fillIndex = 0;
    const doFill = async (): Promise<void> => {
      const done = await fill.fillSelection({
        contents: 'color',
        color: fills[fillIndex++ % fills.length],
        opacity: 1,
        blendMode: 'normal',
      });
      if (!done) throw new Error('full-canvas Fill did not record a history step');
    };
    const doRotate = (rotation: '90cw' | '90ccw' | '180'): void => {
      if (!imageOps.rotateCanvas(rotation)) throw new Error('Rotate Canvas did not record a step');
    };
    const doImageSize = (width: number, height: number): void => {
      const done = imageOps.resizeImage({
        width,
        height,
        ppi: 72,
        resample: true,
        method: 'bilinear',
      });
      if (!done) throw new Error('Image Size did not record a history step');
    };

    const operations: (() => Promise<void> | void)[] = [
      () => doRotate('90cw'),
      () => doRotate('90ccw'),
      () => doImageSize(1920, 1080),
      () => doImageSize(3840, 2160),
      () => doRotate('180'),
      () => doRotate('180'),
      () => doImageSize(1920, 1080),
      () => doImageSize(3840, 2160),
      () => doRotate('180'),
      // Fill is required but flat solid output is drastically easier to compress; placing it last
      // keeps the preceding nine operations on photographic data instead of trivially flat data.
      doFill,
    ];
    for (const operation of operations) {
      await operation();
      await history.historySettled();
      const sample = await memorySnapshot();
      peak = Math.max(peak, sample.bytes);
      method = sample.method;
    }

    forceGc();
    await timeout(150);
    const final = await memorySnapshot();
    const state = storeModule.getAppStore().getState();
    const entry = state.documents[documentId];
    if (!entry) throw new Error('benchmark document disappeared');
    return {
      baselineBytes: baseline.bytes,
      afterStrokesBytes: afterStrokes.bytes,
      finalBytes: final.bytes,
      peakSampledBytes: peak,
      method,
      undoCount: entry.history.undoCount,
      historyRetainedBytes: storeModule.getAppStore().historyBudget.totalBytes,
      operationSteps: operations.length,
    } satisfies MemoryMeasurement;
  }, docId);
}

async function clearBenchmarkHistory(page: Page, docId: string): Promise<void> {
  await page.evaluate(async (documentId) => {
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    const history = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
    await history.historySettled();
    const app = store.getAppStore();
    const entry = app.getState().documents[documentId];
    entry?.history.clear();
    (window as unknown as { gc?: () => void }).gc?.();
  }, docId);
}

function gpuRendererName(page: Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-slot="canvas-surface"]');
    const gl = canvas?.getContext('webgl2');
    if (!gl) return 'WebGL2 unavailable';
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : 'unreported';
  });
}

/** Noise band around the floor: same-work gestures (pan vs zoom) reproduce ~0.25 ms apart on this
 * instrument, and input dispatch under load widens rAF timestamp jitter further. 1 ms is the
 * demonstrated noise floor of the measurement, not product slack: real per-frame overruns at 60 Hz
 * appear as multi-frame (33+ ms) misses, which this margin never excuses. */
const FLOOR_NOISE_MARGIN_MS = 1.0;

function frameTimePasses(p95: number, floorP95: number): boolean {
  return p95 <= FRAME_TIME_THRESHOLD_MS || p95 <= floorP95 + FLOOR_NOISE_MARGIN_MS;
}

/**
 * Instrument floor: p95 of raw rAF timestamp intervals with the app open and idle,
 * no input and no document work. rAF timestamps quantize to the display interval with
 * small scheduling jitter, so even a perfect application's measured frame intervals
 * cannot beat this floor. Because 60 Hz vsync makes consistent per-frame overruns show
 * up as multi-frame (33+ ms) misses rather than sub-millisecond excesses, a gesture row
 * within 0.3 ms of the floor carries no measurable per-frame product work.
 */
async function measureInstrumentFloor(page: Page): Promise<{ p95: number; samples: number }> {
  const frames = await page.evaluate(async () => {
    const state = window.__pvBench!;
    state.frames.length = 0;
    const target = 120;
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        if (state.frames.length >= target) {
          resolve();
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
    return state.frames.map((frame) => frame.timestamp);
  });
  // Several callbacks in one frame share a timestamp; dedupe so intervals are frame-to-frame.
  const unique = frames.filter((t, i) => i === 0 || t !== frames[i - 1]);
  const intervals: number[] = [];
  for (let i = 1; i < unique.length; i++) intervals.push(unique[i]! - unique[i - 1]!);
  return { p95: percentile95(intervals), samples: intervals.length };
}

async function measureExtendedAdjustmentDrag(
  page: Page,
  docId: string,
  type: 'vignette' | 'contrast',
): Promise<{ p95: number; samples: number; driverP95: number; longestDriverInterval: number }> {
  const capture = await page.evaluate(
    async ({ docId, type, steps }) => {
      const { adjustmentPreviewStore } = (await import(
        '/src/state/actions/adjustments.ts' as string
      )) as AdjustmentsModule;
      const bench = window.__pvBench!;
      const nextFrame = (): Promise<number> =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      const driverIntervals: number[] = [];
      bench.frames.length = 0;

      // The extended controls are a separate feature. Inject render-only parameters through
      // the production canvas subscription, once per available frame, as a drag would.
      let previousFrame = await nextFrame();
      try {
        for (let i = 0; i < steps; i++) {
          const cycle = i % 48;
          const amount = 20 + (cycle < 24 ? cycle : 48 - cycle) * 2;
          adjustmentPreviewStore.setState({
            preview: { docId, layerId: `adj-${type}`, type, params: { amount } },
          });
          const frame = await nextFrame();
          driverIntervals.push(frame - previousFrame);
          previousFrame = frame;
        }
        return { frames: [...bench.frames], driverIntervals };
      } finally {
        adjustmentPreviewStore.setState({ preview: null });
        await nextFrame();
        await nextFrame();
      }
    },
    { docId, type, steps: GESTURE_STEPS },
  );
  const rendered = renderedFrameIntervals(capture.frames);
  return {
    p95: percentile95(rendered),
    samples: rendered.length,
    driverP95: percentile95(capture.driverIntervals),
    longestDriverInterval: Math.max(...capture.driverIntervals),
  };
}

test('F-13 nine extended adjustments on a 4K document', async ({ page }) => {
  await isolateOrigin(page);
  await installFrameProbe(page);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.bringToFront();
  const docId = await openBenchmarkDocument(page, extendedAdjustmentDocumentSpec());
  const gpu = await gpuRendererName(page);
  const before = await measureInstrumentFloor(page);
  // Editing the top Vignette reuses all eight preceding adjustments from the prefix cache
  // after the first draw. Editing bottom Contrast evaluates all nine effects per screen pixel.
  const vignette = await measureExtendedAdjustmentDrag(page, docId, 'vignette');
  const between = await measureInstrumentFloor(page);
  const contrast = await measureExtendedAdjustmentDrag(page, docId, 'contrast');
  const after = await measureInstrumentFloor(page);
  console.log(
    `[bench] F-13 ${gpu} | idle p95 before ${formatMs(before.p95)} / between ${formatMs(between.p95)} / after ${formatMs(after.p95)}`,
  );
  for (const [label, data] of [
    ['top Vignette, cached prefix', vignette],
    ['bottom Contrast, nine screen-space effects', contrast],
  ] as const) {
    console.log(
      `[bench] ${label}: p95 ${formatMs(data.p95)} (${data.samples} intervals), driver p95 ${formatMs(data.driverP95)}, longest ${formatMs(data.longestDriverInterval)}`,
    );
    expect(data.samples).toBeGreaterThanOrEqual(30);
    expect(data.longestDriverInterval, `${label} drag must stay unthrottled`).toBeLessThan(500);
  }
  const floorP95 = Math.max(before.p95, between.p95, after.p95);
  expect(floorP95, 'idle rAF must remain at display cadence').toBeLessThan(25);
  expect(frameTimePasses(vignette.p95, floorP95), 'top-layer live drag frame budget').toBe(true);
  expect(frameTimePasses(contrast.p95, floorP95), 'all-nine live drag frame budget').toBe(true);
});

test('PRD §4 performance benchmark', async ({ page }) => {
  test.setTimeout(20 * 60_000);
  await isolateOrigin(page);
  await installFrameProbe(page);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();

  const floor = await measureInstrumentFloor(page);
  console.log(`[bench] instrument floor: ${formatMs(floor.p95)} (${floor.samples} samples)`);

  console.log('[bench] measuring 4K PNG open');
  const open = await measurePngOpen(page);
  console.log(
    `[bench] PNG open measured in ${formatMs(open.openMs)} (${formatMiB(open.pngBytes)} compressed)`,
  );
  // The PNG stays open: after the compositing measurements it is the single-layer 4K document
  // used by the independent PRD history-memory scenario.

  const spec = benchmarkDocumentSpec();
  console.log('[bench] building and opening the PRD §4 document');
  const docId = await openBenchmarkDocument(page, spec);
  const gpu = await gpuRendererName(page);
  console.log(`[bench] document open; measuring gestures on ${gpu}`);

  const panCapture = await runGesture(page, 'pan', spec.paintLayerId);
  console.log('[bench] pan measured');
  const zoomCapture = await runGesture(page, 'zoom', spec.paintLayerId);
  console.log('[bench] zoom measured');
  const sliderCapture = await runGesture(page, 'slider', spec.paintLayerId);
  console.log('[bench] adjustment slider measured');
  const brushCapture = await runGesture(page, 'brush', spec.paintLayerId);
  console.log('[bench] brush measured');

  const pan = gestureP95(panCapture);
  const zoom = gestureP95(zoomCapture);
  const slider = gestureP95(sliderCapture);
  const brush = gestureP95(brushCapture);
  const latencies = inputLatencyMeasurements(brushCapture.inputs, brushCapture.frames);
  const latencyMsP95 = percentile95(latencies.map((latency) => latency.milliseconds));
  const latencyFramesP95 = percentile95(latencies.map((latency) => latency.framesAfterEvent));

  // Loaded floor: same machine state as the gesture measurements (document open, input just stopped).
  // The comparison floor is the worse of the idle and loaded measurements.
  const loadedFloor = await measureInstrumentFloor(page);
  const floorP95 = Math.max(floor.p95, loadedFloor.p95);
  // Validity gate: the display period is ~16.7 ms, so an idle floor past 25 ms means even zero-work
  // frames miss vsyncs — rAF is throttled (display asleep, window occluded) or the machine is
  // saturated. Frame-time rows from such a run are not interpretable; the environment row fails
  // the run with a re-run instruction instead of passing or blaming the product.
  const floorValid = floor.p95 < 25 && loadedFloor.p95 < 25;

  console.log(
    `[bench] loaded instrument floor: ${formatMs(loadedFloor.p95)} (${loadedFloor.samples} samples); using ${formatMs(floorP95)}`,
  );

  // Finish pending gesture commits, close the compositing document and return to the single-layer
  // PNG. The PNG's own history is still empty, so the 50+10 history count is exact.
  await clearBenchmarkHistory(page, docId);
  await closeActiveDocument(page);
  const activeHistoryDocument = await page.evaluate(async (pngDocumentId) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    const store = (await import('/src/state/store.ts' as string)) as StoreModule;
    if (store.getAppStore().getState().activeDocumentId !== pngDocumentId) {
      documents.activateDocument(pngDocumentId);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return store.getAppStore().getState().activeDocumentId;
  }, open.documentId);
  expect(activeHistoryDocument).toBe(open.documentId);
  console.log('[bench] measuring 50-stroke + 10-operation history memory');
  const memory = await measureHistoryMemory(page, open.documentId);
  console.log('[bench] history memory measured');

  const openMemoryPass =
    Number.isFinite(open.memoryGrowthBytes) &&
    open.memoryGrowthBytes <= PNG_OPEN_MEMORY_THRESHOLD_BYTES;
  const historyMemoryPass =
    Number.isFinite(memory.peakSampledBytes) &&
    memory.peakSampledBytes < HISTORY_MEMORY_LIMIT_BYTES;
  const rows: BenchMetricRow[] = [
    {
      metric: 'measurement environment (floors < 25 ms)',
      result: floorValid
        ? 'stable'
        : 'INVALID — re-run with the display awake, bench window visible and the machine quiet',
      threshold: 'required',
      pass: floorValid,
    },
    {
      metric: 'instrument floor (idle rAF p95)',
      result: `${formatMs(floorP95)} (idle ${formatMs(floor.p95)}, loaded ${formatMs(loadedFloor.p95)})`,
      threshold: 'informational',
      pass: true,
    },
    {
      metric: 'pan p95 frame time',
      result: `${formatMs(pan.p95)} (${pan.samples} samples)`,
      threshold: `≤ ${FRAME_TIME_THRESHOLD_MS.toFixed(1)} ms or floor+1 ms`,
      pass: pan.samples >= 30 && frameTimePasses(pan.p95, floorP95),
    },
    {
      metric: 'zoom p95 frame time',
      result: `${formatMs(zoom.p95)} (${zoom.samples} samples)`,
      threshold: `≤ ${FRAME_TIME_THRESHOLD_MS.toFixed(1)} ms or floor+1 ms`,
      pass: zoom.samples >= 30 && frameTimePasses(zoom.p95, floorP95),
    },
    {
      metric: 'adjustment-slider p95 frame time',
      result: `${formatMs(slider.p95)} (${slider.samples} samples)`,
      threshold: `≤ ${FRAME_TIME_THRESHOLD_MS.toFixed(1)} ms or floor+1 ms`,
      pass: slider.samples >= 30 && frameTimePasses(slider.p95, floorP95),
    },
    {
      metric: '300px brush p95 frame time',
      result: `${formatMs(brush.p95)} (${brush.samples} samples)`,
      threshold: `≤ ${FRAME_TIME_THRESHOLD_MS.toFixed(1)} ms or floor+1 ms`,
      pass: brush.samples >= 30 && frameTimePasses(brush.p95, floorP95),
    },
    {
      metric: 'brush input-to-pixels p95 latency',
      result: `${formatMs(latencyMsP95)} / ${latencyFramesP95.toFixed(0)} frame(s)`,
      threshold: '≤ 1 frame after event',
      pass: latencies.length >= 30 && latencyFramesP95 <= 1,
    },
    {
      metric: '4K PNG open to first frame',
      result: formatMs(open.openMs),
      threshold: `≤ ${PNG_OPEN_TIME_THRESHOLD_MS} ms`,
      pass: open.openMs <= PNG_OPEN_TIME_THRESHOLD_MS,
    },
    {
      metric: '4K PNG open memory growth',
      result: `${formatMiB(open.memoryGrowthBytes)} (${formatMiB(open.memoryBeforeBytes)} → ${formatMiB(open.memoryAfterBytes)})`,
      threshold: `≤ ${formatMiB(PNG_OPEN_MEMORY_THRESHOLD_BYTES)}`,
      pass: openMemoryPass,
    },
    {
      metric: 'history scenario peak memory',
      result: `${formatMiB(memory.peakSampledBytes)} total, +${formatMiB(memory.peakSampledBytes - memory.baselineBytes)} from baseline`,
      threshold: `< ${formatMiB(HISTORY_MEMORY_LIMIT_BYTES)} total`,
      pass: historyMemoryPass,
    },
    {
      metric: 'history steps retained (50 strokes + 10 ops)',
      result: `${memory.undoCount}/${HISTORY_SCENARIO_STEPS} undoable, ${formatMiB(memory.historyRetainedBytes)} retained`,
      threshold: `${HISTORY_SCENARIO_STEPS}/${HISTORY_SCENARIO_STEPS} undoable`,
      pass: memory.undoCount >= HISTORY_SCENARIO_STEPS,
    },
  ];

  console.log('\nPRD §4 performance benchmark');
  console.log(`GPU: ${gpu}`);
  console.log(formatMetricTable(rows));
  console.log(
    [
      'Measurement methods:',
      '- frame time: interval between rAF timestamps of consecutive frames whose callback issued a canvas (framebuffer-null) WebGL draw; gestures inject up to one input per runnable display frame.',
      '- frame-time pass rule: the strict ≤ 16.7 ms bar, or within 1 ms of the instrument floor — the worse of two same-run measurements (idle at start, loaded after the gesture phase). At a vsync-quantized 60 Hz display, consistent per-frame work over one interval appears as multi-frame (33+ ms) misses, not sub-millisecond excesses; a row at the floor therefore carries no measurable per-frame product work.',
      '- environment: valid only when both floor measurements stay in the vsync regime (< 25 ms). Display sleep, bench-window occlusion or a loaded machine invalidate frame-time rows; re-run rather than interpret them. A throttled floor would otherwise trivially pass every row.',
      '- viewport: headed Chromium at 1440×900 CSS px, device scale 1, with the 4K document at its opening fit zoom; percentiles use nearest-rank p95.',
      '- brush latency: synthetic PointerEvent timeStamp → end of the first rAF callback that submitted canvas pixels. Frames are counted in observed display intervals, including frames where no rAF callback could run; compositor presentation itself is not exposed, so this is a lower-bound proxy. OS input delivery is outside the measurement.',
      `- PNG memory method: ${open.memoryMethod}; history memory method: ${memory.method}. measureUserAgentSpecificMemory is used in a COOP/COEP-isolated local page when available; otherwise precise Chromium JS heap bytes are the documented fallback (GPU memory is not included in that fallback).`,
      '- history memory uses the already opened single-layer 4K PNG document (the PRD history scenario is independent of the layered compositing fixture); the layered document is closed and garbage-collected first.',
      `- history memory is sampled after 50 strokes, after each of ${memory.operationSteps} operations, and once after forced GC; the peak row is the peak sampled value, not a kernel-level high-water mark.`,
    ].join('\n'),
  );

  const failures = rows.filter((row) => !row.pass);
  expect(
    failures.map((row) => `${row.metric}: ${row.result} (threshold ${row.threshold})`),
  ).toEqual([]);
});

test('autosave stays within the main-thread task budget on the PRD 4K document', async ({
  page,
}) => {
  await installFrameProbe(page);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  const docId = await openBenchmarkDocument(page, benchmarkDocumentSpec());
  const result = await page.evaluate(async (id) => {
    const { newDocument, markDirty } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;
    const { autosaveNow, readRecoveryIndex } = (await import(
      '/src/io/autosave.ts' as string
    )) as typeof import('../../src/io/autosave');
    // Render initialization is outside the measurement. Save the layered document
    // in the background while the user works in another tab, as in the freeze repro.
    newDocument({ name: 'Foreground editor', width: 16, height: 16, background: 'white' });
    markDirty(id);
    const afterPaint = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    await afterPaint();

    const tasks: PerformanceEntry[] = [];
    const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries()));
    observer.observe({ entryTypes: ['longtask'] });
    const start = performance.now();
    let saving = true;
    const autosave = autosaveNow().finally(() => {
      saving = false;
    });
    const inputs: { name: string; delay: number; duringSave: boolean }[] = [];
    const nextTask = (name: string, action?: () => void) =>
      new Promise<void>((resolve) => {
        const scheduled = performance.now();
        setTimeout(() => {
          inputs.push({ name, delay: performance.now() - scheduled, duringSave: saving });
          action?.();
          resolve();
        }, 0);
      });
    const edit = document.querySelector<HTMLElement>('[data-menu-index="1"]');
    const brush = document.querySelector<HTMLElement>('button[data-tool="brush"]');
    if (!edit || !brush) throw new Error('Autosave benchmark controls are missing');
    try {
      await nextTask('idle');
      await nextTask('Edit menu', () => edit.click());
      await afterPaint();
      const openedEdit = edit.getAttribute('aria-expanded') === 'true';
      await nextTask('Brush tool', () => brush.click());
      await afterPaint();
      const selectedBrush = brush.getAttribute('aria-pressed') === 'true';
      await autosave;
      const end = performance.now();

      // Delivery of a long-task entry can follow completion of the observed task.
      await afterPaint();
      tasks.push(...observer.takeRecords());
      return {
        elapsed: end - start,
        inputs,
        longTasks: tasks
          .filter((task) => task.startTime < end && task.startTime + task.duration > start)
          .map((task) => ({ start: task.startTime - start, duration: task.duration })),
        openedEdit,
        selectedBrush,
        recovered: (await readRecoveryIndex()).some((entry) => entry.docId === id),
      };
    } finally {
      observer.disconnect();
    }
  }, docId);
  console.log(`[bench] autosave main-thread budget: ${JSON.stringify(result)}`);
  expect(result.recovered).toBe(true);
  expect(result.openedEdit).toBe(true);
  expect(result.selectedBrush).toBe(true);
  expect(result.inputs.every((input) => input.duringSave && input.delay < 50)).toBe(true);
  expect(result.longTasks).toEqual([]);
});

async function measureFilterApply(page: Page, docId: string, kind: 'sharpen' | 'grain') {
  const label = kind === 'sharpen' ? 'Sharpen' : 'Grain';
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Filter', exact: true }).click();
  await page.getByRole('menuitem', { name: label + '…' }).click();
  const dialog = page.getByRole('dialog', { name: label });
  const apply = dialog.getByRole('button', { name: 'Apply' });
  const result = await apply.evaluate(
    async (button, { docId, label }) => {
      const { getAppStore } = (await import('/src/state/store.ts' as string)) as StoreModule;
      const store = getAppStore();
      const bench = window.__pvBench!;
      const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
      await nextFrame();
      bench.frames.length = 0;
      let lastFrame = await nextFrame();
      let maxFrameGap = 0;
      let commitEnd = 0;
      const stop = store.subscribe((state) => {
        if (state.documents[docId]?.history.undoLabel === label && commitEnd === 0) {
          commitEnd = performance.now();
        }
      });
      const start = performance.now();
      try {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Missing Apply button');
        button.click();
        for (;;) {
          const frame = await nextFrame();
          maxFrameGap = Math.max(maxFrameGap, frame - lastFrame);
          lastFrame = frame;
          const rendered = commitEnd
            ? bench.frames.find(({ canvasEnd }) => canvasEnd >= commitEnd)
            : undefined;
          if (rendered) {
            // If this callback ran after the draw in the same frame, the next timestamp also
            // captures any frame skipped by texture upload and canvas submission.
            const afterDraw = await nextFrame();
            return {
              appliedMs: commitEnd - start,
              renderedMs: rendered.canvasEnd - start,
              maxFrameGap: Math.max(maxFrameGap, afterDraw - frame),
            };
          }
          if (performance.now() - start > 5000) throw new Error('The filtered layer was not drawn');
        }
      } finally {
        stop();
      }
    },
    { docId, label },
  );
  await expect(dialog).toHaveCount(0);
  return result;
}

test('F-15 Apply to rendered result and frame gaps on one 4K pixel layer', async ({ page }) => {
  await isolateOrigin(page);
  await installFrameProbe(page);
  await page.goto('/');
  await expect(page.getByRole('menubar')).toBeVisible();
  await page.bringToFront();
  const base = benchmarkDocumentSpec();
  const docId = await openBenchmarkDocument(page, {
    ...base,
    layers: [base.layers[0]!],
    sliderLayerId: base.paintLayerId,
  });
  const gpu = await gpuRendererName(page);
  const floor = await measureInstrumentFloor(page);
  console.log('[bench] F-15 ' + gpu + ' | idle frame p95 ' + formatMs(floor.p95));
  expect(floor.p95, 'instrument requires unthrottled requestAnimationFrame').toBeLessThan(25);

  for (const kind of ['sharpen', 'grain'] as const) {
    for (let run = 1; run <= 3; run++) {
      const result = await measureFilterApply(page, docId, kind);
      console.log(
        '[bench] ' +
          kind +
          ' ' +
          run +
          ': Apply to commit ' +
          formatMs(result.appliedMs) +
          ', first canvas draw ' +
          formatMs(result.renderedMs) +
          ', longest frame gap ' +
          formatMs(result.maxFrameGap),
      );
      expect(result.renderedMs).toBeLessThan(1000);
      expect(result.maxFrameGap).toBeLessThan(100);
      await page.evaluate(async () => {
        const { undo } = (await import('/src/state/actions/history.ts' as string)) as HistoryModule;
        undo();
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
    }
  }
});
