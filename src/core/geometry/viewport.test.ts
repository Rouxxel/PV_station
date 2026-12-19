import { describe, expect, it } from 'vitest';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_PRESETS,
  actualPixels,
  applyMat3,
  clampZoom,
  createViewport,
  docToClipMatrix,
  docToDeviceMatrix,
  docToScreen,
  docToScreenMatrix,
  fitToView,
  nextZoomPreset,
  panBy,
  previousZoomPreset,
  screenToDoc,
  screenToDocMatrix,
  setCanvasSize,
  zoomAt,
  zoomIn,
  zoomOut,
  type Point,
  type Viewport,
} from './viewport';

const EPS = 1e-9;

function expectPointClose(actual: Point, expected: Point, eps = EPS): void {
  expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(eps);
  expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(eps);
}

function view(overrides: Partial<Viewport> = {}): Viewport {
  return createViewport({ canvasWidth: 1600, canvasHeight: 900, ...overrides });
}

describe('createViewport', () => {
  it('applies defaults and freezes the value', () => {
    const v = createViewport({ canvasWidth: 800, canvasHeight: 600 });
    expect(v).toEqual({
      zoom: 1,
      panX: 0,
      panY: 0,
      canvasWidth: 800,
      canvasHeight: 600,
      devicePixelRatio: 1,
    });
    expect(Object.isFrozen(v)).toBe(true);
  });

  it('clamps the initial zoom', () => {
    expect(view({ zoom: 100 }).zoom).toBe(MAX_ZOOM);
    expect(view({ zoom: 0 }).zoom).toBe(MIN_ZOOM);
  });

  it('rejects invalid input', () => {
    expect(() => createViewport({ canvasWidth: -1, canvasHeight: 10 })).toThrow(RangeError);
    expect(() => createViewport({ canvasWidth: 10, canvasHeight: NaN })).toThrow(RangeError);
    expect(() => view({ devicePixelRatio: 0 })).toThrow(RangeError);
    expect(() => view({ panX: Infinity })).toThrow(RangeError);
  });
});

describe('clampZoom', () => {
  it('clamps to 1 %–3200 %', () => {
    expect(clampZoom(0.001)).toBe(0.01);
    expect(clampZoom(0.5)).toBe(0.5);
    expect(clampZoom(1000)).toBe(32);
    expect(() => clampZoom(NaN)).toThrow(RangeError);
  });
});

describe('screen ↔ doc', () => {
  it('maps 1 document pixel to 1 device pixel (= 1/1.5 CSS px) at 100 % on DPR 1.5', () => {
    const v = view({ devicePixelRatio: 1.5 });
    const a = docToScreen(v, { x: 10, y: 20 });
    const b = docToScreen(v, { x: 11, y: 21 });
    expect(b.x - a.x).toBeCloseTo(1 / 1.5, 12);
    expect(b.y - a.y).toBeCloseTo(1 / 1.5, 12);
    const device = applyMat3(docToDeviceMatrix(v), { x: 1, y: 1 });
    expectPointClose(device, { x: 1, y: 1 });
  });

  it('round-trips for several zooms, pans and DPRs', () => {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      for (const zoom of [0.01, 0.37, 1, 3, 32]) {
        const v = view({ devicePixelRatio: dpr, zoom, panX: -123.4, panY: 56.7 });
        for (const p of [
          { x: 0, y: 0 },
          { x: 12.5, y: 99.25 },
          { x: -40, y: 1234.5 },
        ]) {
          expectPointClose(docToScreen(v, screenToDoc(v, p)), p, 1e-9);
          expectPointClose(screenToDoc(v, docToScreen(v, p)), p, 1e-9);
        }
      }
    }
  });

  it('matrix getters agree with the point functions', () => {
    const v = view({ devicePixelRatio: 1.5, zoom: 2.5, panX: 30, panY: -12 });
    const p = { x: 7.5, y: 3.25 };
    expectPointClose(applyMat3(docToScreenMatrix(v), p), docToScreen(v, p));
    expectPointClose(applyMat3(screenToDocMatrix(v), p), screenToDoc(v, p));
  });
});

describe('docToClipMatrix', () => {
  it('maps the canvas corners to clip space with +y up', () => {
    const v = view({ zoom: 2, panX: 100, panY: 50 });
    // Document points at the device corners (0,0) and (canvasWidth, canvasHeight).
    const topLeft = { x: -50, y: -25 };
    const bottomRight = { x: (1600 - 100) / 2, y: (900 - 50) / 2 };
    const m = docToClipMatrix(v);
    expectPointClose(applyMat3(m, topLeft), { x: -1, y: 1 });
    expectPointClose(applyMat3(m, bottomRight), { x: 1, y: -1 });
  });

  it('rejects an empty canvas', () => {
    expect(() => docToClipMatrix(view({ canvasWidth: 0 }))).toThrow(RangeError);
  });
});

describe('zoomAt', () => {
  it('keeps the document point under the cursor fixed for several factors and DPRs', () => {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      for (const factor of [1.1, 0.5, 2, 1 / 3, 7.3, 0.013]) {
        const v = view({ devicePixelRatio: dpr, zoom: 0.8, panX: 40, panY: -15 });
        const cursor = { x: 333.3, y: 222.2 };
        const before = screenToDoc(v, cursor);
        const z = zoomAt(v, { factor }, cursor);
        expect(z.zoom).toBeCloseTo(clampZoom(0.8 * factor), 12);
        expectPointClose(screenToDoc(z, cursor), before);
      }
    }
  });

  it('supports absolute zoom and clamps', () => {
    const v = view({ devicePixelRatio: 1.5 });
    const cursor = { x: 100, y: 100 };
    const before = screenToDoc(v, cursor);
    const z = zoomAt(v, { absolute: 500 }, cursor);
    expect(z.zoom).toBe(MAX_ZOOM);
    expectPointClose(screenToDoc(z, cursor), before);
    expect(zoomAt(v, { absolute: 0 }, cursor).zoom).toBe(MIN_ZOOM);
  });

  it('does not mutate the input', () => {
    const v = view();
    zoomAt(v, { factor: 2 }, { x: 10, y: 10 });
    expect(v.zoom).toBe(1);
  });
});

describe('panBy', () => {
  it('moves the document by the CSS-px delta on screen', () => {
    const v = view({ devicePixelRatio: 1.5, zoom: 3 });
    const p = { x: 5, y: 5 };
    const moved = panBy(v, 10, -4);
    const a = docToScreen(v, p);
    expectPointClose(docToScreen(moved, p), { x: a.x + 10, y: a.y - 4 });
  });
});

describe('fitToView', () => {
  it('fits the limiting dimension with the margin and centres the document', () => {
    const v = view({ devicePixelRatio: 1.5 }); // 1600×900 device = 1066.67×600 CSS
    const margin = 20;
    const f = fitToView(v, 4000, 3000, margin);
    // Height limits: (900 - 2·20·1.5) / 3000.
    expect(f.zoom).toBeCloseTo((900 - 60) / 3000, 12);
    const tl = docToScreen(f, { x: 0, y: 0 });
    const br = docToScreen(f, { x: 4000, y: 3000 });
    expect(tl.y).toBeCloseTo(margin, 9);
    expect(600 - br.y).toBeCloseTo(margin, 9);
    expect(tl.x).toBeGreaterThanOrEqual(margin);
    expect(tl.x).toBeCloseTo(1600 / 1.5 - br.x, 9);
  });

  it('fits the width when it is the limiting dimension', () => {
    const f = fitToView(view(), 3000, 300, 10);
    expect(f.zoom).toBeCloseTo((1600 - 20) / 3000, 12);
    const tl = docToScreen(f, { x: 0, y: 0 });
    expect(tl.x).toBeCloseTo(10, 9);
    expect(tl.y).toBeCloseTo((900 - 300 * f.zoom) / 2, 9);
  });

  it('clamps the zoom for tiny documents', () => {
    expect(fitToView(view(), 1, 1, 0).zoom).toBe(MAX_ZOOM);
  });

  it('rejects empty documents', () => {
    expect(() => fitToView(view(), 0, 10)).toThrow(RangeError);
  });
});

describe('actualPixels', () => {
  it('sets 100 % and centres the document', () => {
    const v = view({ devicePixelRatio: 2, zoom: 5, panX: 999 });
    const a = actualPixels(v, 400, 300);
    expect(a.zoom).toBe(1);
    expect(a.panX).toBe((1600 - 400) / 2);
    expect(a.panY).toBe((900 - 300) / 2);
  });
});

describe('zoom presets', () => {
  it('lists 1 %–3200 % ascending', () => {
    expect(ZOOM_PRESETS[0]).toBe(MIN_ZOOM);
    expect(ZOOM_PRESETS[ZOOM_PRESETS.length - 1]).toBe(MAX_ZOOM);
    const percents = ZOOM_PRESETS.map((z) => Math.round(z * 10000) / 100);
    expect(percents).toEqual([
      1, 2, 3, 4, 5, 6.25, 8.33, 12.5, 16.67, 25, 33.33, 50, 66.67, 100, 150, 200, 300, 400, 500,
      600, 700, 800, 1200, 1600, 2400, 3200,
    ]);
  });

  it('steps in through every preset and clamps at 3200 %', () => {
    let v = view({ zoom: MIN_ZOOM });
    for (const preset of ZOOM_PRESETS.slice(1)) {
      v = zoomIn(v);
      expect(v.zoom).toBe(preset);
    }
    expect(zoomIn(v).zoom).toBe(MAX_ZOOM);
  });

  it('steps out through every preset and clamps at 1 %', () => {
    let v = view({ zoom: MAX_ZOOM });
    for (const preset of [...ZOOM_PRESETS].reverse().slice(1)) {
      v = zoomOut(v);
      expect(v.zoom).toBe(preset);
    }
    expect(zoomOut(v).zoom).toBe(MIN_ZOOM);
  });

  it('snaps from between presets to the neighbouring preset', () => {
    expect(nextZoomPreset(0.9)).toBe(1);
    expect(previousZoomPreset(0.9)).toBe(2 / 3);
    expect(nextZoomPreset(1 + 1e-12)).toBe(1.5);
    expect(previousZoomPreset(1 - 1e-12)).toBe(2 / 3);
  });

  it('keeps the anchor fixed (default: canvas centre)', () => {
    const v = view({ devicePixelRatio: 1.5, zoom: 0.9, panX: 12, panY: 34 });
    const centre = { x: 1600 / 2 / 1.5, y: 900 / 2 / 1.5 };
    expectPointClose(screenToDoc(zoomIn(v), centre), screenToDoc(v, centre));
    const cursor = { x: 50, y: 70 };
    expectPointClose(screenToDoc(zoomOut(v, cursor), cursor), screenToDoc(v, cursor));
  });
});

describe('setCanvasSize', () => {
  it('keeps the document point at the view centre stable', () => {
    const v = view({ devicePixelRatio: 1.25, zoom: 2.2, panX: -80, panY: 15 });
    const centreDoc = screenToDoc(v, { x: 1600 / 2 / 1.25, y: 900 / 2 / 1.25 });
    const r = setCanvasSize(v, 1000, 1200);
    expect(r.canvasWidth).toBe(1000);
    expect(r.canvasHeight).toBe(1200);
    expect(r.zoom).toBe(v.zoom);
    expectPointClose(screenToDoc(r, { x: 1000 / 2 / 1.25, y: 1200 / 2 / 1.25 }), centreDoc);
  });

  it('rejects negative sizes', () => {
    expect(() => setCanvasSize(view(), -1, 10)).toThrow(RangeError);
  });
});
