import { describe, expect, it } from 'vitest';
import {
  actualPixelsViewport,
  fitViewport,
  openingViewport,
  pruneViewports,
  setViewport,
  getViewport,
} from '../app/canvas/viewportState';
import { formatZoomPercent } from '../app/status/StatusBar';
import { createDocument } from '../core/document/ops';
import { createViewport, screenToDoc, type Viewport } from '../core/geometry/viewport';
import { createAppStore } from '../state/store';
import { tool as hand } from './hand';
import type { ToolContext, ToolPointer } from './types';
import { tool as zoom } from './zoom';

function pointer(screenX: number, screenY: number, extra: Partial<ToolPointer> = {}): ToolPointer {
  return {
    docX: 0,
    docY: 0,
    screenX,
    screenY,
    pressure: 1,
    pointerType: 'mouse',
    buttons: 1,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    timeStamp: 0,
    pointerId: 1,
    ...extra,
  };
}

/** A context whose view holds a mutable viewport, like the canvas view provides. */
function context(initial: Viewport): ToolContext & { current: () => Viewport } {
  let current = initial;
  const store = createAppStore({ storage: null });
  return {
    doc: createDocument({ name: 'Test', width: 100, height: 80 }),
    viewport: initial,
    view: {
      get viewport() {
        return current;
      },
      setViewport: (v) => {
        current = v;
      },
    },
    renderer: {},
    colors: { fg: '#000000', bg: '#ffffff' },
    options: {},
    actions: { store, commit: () => false },
    current: () => current,
  };
}

const base = createViewport({ canvasWidth: 800, canvasHeight: 600, devicePixelRatio: 2 });

describe('hand tool', () => {
  it('pans 1:1 with the drag (CSS px -> device px) and stops on pointer up', () => {
    const ctx = context(base);
    hand.onPointerDown?.(pointer(10, 10), ctx);
    hand.onPointerMove?.(pointer(15, 7), ctx);
    hand.onPointerMove?.(pointer(25, 4), ctx);
    hand.onPointerUp?.(pointer(30, 0), ctx);
    expect(ctx.current()).toMatchObject({ panX: 40, panY: -20, zoom: 1 });
    hand.onPointerMove?.(pointer(100, 100), ctx);
    expect(ctx.current()).toMatchObject({ panX: 40, panY: -20 });
  });

  it('ignores moves of other pointers and hover moves', () => {
    const ctx = context(base);
    hand.onPointerMove?.(pointer(50, 50, { buttons: 0 }), ctx);
    hand.onPointerDown?.(pointer(0, 0), ctx);
    hand.onPointerMove?.(pointer(9, 9, { pointerId: 2 }), ctx);
    hand.onPointerUp?.(pointer(0, 0), ctx);
    expect(ctx.current()).toBe(base);
  });
});

describe('zoom tool', () => {
  it('steps the zoom in about the click and out with Alt, keeping the point fixed', () => {
    const ctx = context(base);
    const at = pointer(123, 77);
    const before = screenToDoc(base, { x: 123, y: 77 });
    zoom.onPointerDown?.(at, ctx);
    expect(ctx.current().zoom).toBe(1.5);
    const after = screenToDoc(ctx.current(), { x: 123, y: 77 });
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
    zoom.onPointerDown?.(pointer(123, 77, { altKey: true }), ctx);
    zoom.onPointerDown?.(pointer(123, 77, { altKey: true }), ctx);
    expect(ctx.current().zoom).toBeCloseTo(2 / 3, 12);
  });

  it('declares the H and Z canvas shortcuts', () => {
    expect(hand.shortcut).toEqual({ keys: 'H', context: 'canvas' });
    expect(zoom.shortcut).toEqual({ keys: 'Z', context: 'canvas' });
  });
});

describe('view state', () => {
  it('opens small documents at 100 % and large ones fitted, on whole device pixels', () => {
    const small = openingViewport(base, { width: 101, height: 51 });
    expect(small).toMatchObject({ zoom: 1, panX: 350, panY: 275 });
    const large = openingViewport(base, { width: 4000, height: 1000 });
    expect(large.zoom).toBeCloseTo((800 - 64) / 4000, 12);
    expect(Number.isInteger(large.panX) && Number.isInteger(large.panY)).toBe(true);
  });

  it('fit and actual pixels centre the document', () => {
    expect(actualPixelsViewport(base, { width: 200, height: 100 })).toMatchObject({
      zoom: 1,
      panX: 300,
      panY: 250,
    });
    expect(fitViewport(base, { width: 100, height: 100 }).zoom).toBeCloseTo(5.36, 12);
  });

  it('keeps viewports per document and prunes closed ones', () => {
    setViewport('a', base);
    setViewport('b', fitViewport(base, { width: 10, height: 10 }));
    pruneViewports(['b']);
    expect(getViewport('a')).toBeUndefined();
    expect(getViewport('b')?.zoom).toBe(32);
  });

  it('formats the zoom for the status bar', () => {
    expect(formatZoomPercent(1)).toBe('100');
    expect(formatZoomPercent(1 / 12)).toBe('8.33');
    expect(formatZoomPercent(2 / 3)).toBe('66.67');
    expect(formatZoomPercent(0.125)).toBe('12.5');
  });
});
