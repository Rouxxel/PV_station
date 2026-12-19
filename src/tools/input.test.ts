import { describe, expect, it } from 'vitest';
import { createViewport, screenToDoc } from '../core/geometry/viewport';
import { normalizePressure, toToolPointers, type PointerEventLike } from './input';

function pointerEvent(init: Partial<PointerEventLike> = {}): PointerEventLike {
  return {
    clientX: 0,
    clientY: 0,
    pressure: 0.5,
    pointerType: 'mouse',
    buttons: 1,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    timeStamp: 0,
    pointerId: 1,
    ...init,
  };
}

const rect = { left: 10, top: 20 };
const viewport = createViewport({ canvasWidth: 800, canvasHeight: 600 });

describe('toToolPointers', () => {
  it('expands coalesced events in order', () => {
    const samples = [1, 2, 3].map((i) =>
      pointerEvent({ clientX: 10 + i, clientY: 20 + i, timeStamp: i }),
    );
    const event = pointerEvent({
      clientX: 13,
      clientY: 23,
      timeStamp: 3,
      getCoalescedEvents: () => samples,
    });
    const pointers = toToolPointers(event, viewport, rect, false);
    expect(pointers.map((p) => [p.docX, p.docY, p.timeStamp])).toEqual([
      [1, 1, 1],
      [2, 2, 2],
      [3, 3, 3],
    ]);
  });

  it('falls back to the event itself without coalesced samples', () => {
    for (const getCoalescedEvents of [undefined, () => []]) {
      const event = pointerEvent({ clientX: 15, clientY: 25, getCoalescedEvents });
      const pointers = toToolPointers(event, viewport, rect, false);
      expect(pointers).toHaveLength(1);
      expect(pointers[0]).toMatchObject({ docX: 5, docY: 5, screenX: 5, screenY: 5 });
    }
  });

  it('reports mouse and touch pressure as 1.0', () => {
    for (const pointerType of ['mouse', 'touch']) {
      const [p] = toToolPointers(pointerEvent({ pointerType, pressure: 0.5 }), viewport, rect);
      expect(p?.pressure).toBe(1);
    }
  });

  it('passes pen pressure through', () => {
    const [p] = toToolPointers(
      pointerEvent({ pointerType: 'pen', pressure: 0.37 }),
      viewport,
      rect,
    );
    expect(p?.pressure).toBe(0.37);
  });

  it('keeps a pen reporting 0 while pressed and never returns NaN', () => {
    expect(normalizePressure(pointerEvent({ pointerType: 'pen', pressure: 0, buttons: 1 }))).toBe(
      0,
    );
    expect(normalizePressure(pointerEvent({ pointerType: 'pen', pressure: NaN, buttons: 1 }))).toBe(
      0.5,
    );
    expect(normalizePressure(pointerEvent({ pointerType: 'pen', pressure: NaN, buttons: 0 }))).toBe(
      0,
    );
    expect(normalizePressure(pointerEvent({ pointerType: 'pen', pressure: 1.4 }))).toBe(1);
  });

  it.each([1, 1.5])('matches viewport.screenToDoc at DPR %s', (devicePixelRatio) => {
    const v = createViewport({
      canvasWidth: 1200,
      canvasHeight: 900,
      devicePixelRatio,
      zoom: 2,
      panX: 30,
      panY: -12,
    });
    const event = pointerEvent({ clientX: 110, clientY: 70 });
    const [p] = toToolPointers(event, v, rect, false);
    const expected = screenToDoc(v, { x: 100, y: 50 });
    expect(p).toMatchObject({ screenX: 100, screenY: 50, docX: expected.x, docY: expected.y });
    // Device = CSS × DPR; doc = (device − pan) / zoom.
    expect(p?.docX).toBeCloseTo((100 * devicePixelRatio - 30) / 2, 12);
    expect(p?.docY).toBeCloseTo((50 * devicePixelRatio + 12) / 2, 12);
  });

  it('copies buttons, modifiers and ids', () => {
    const event = pointerEvent({
      buttons: 2,
      shiftKey: true,
      altKey: true,
      pointerId: 7,
      pointerType: 'pen',
      timeStamp: 42,
    });
    expect(toToolPointers(event, viewport, rect, false)[0]).toMatchObject({
      buttons: 2,
      shiftKey: true,
      altKey: true,
      pointerId: 7,
      pointerType: 'pen',
      timeStamp: 42,
    });
  });

  it('normalises the shortcut modifier: Ctrl elsewhere, Cmd on macOS', () => {
    const ctrl = pointerEvent({ ctrlKey: true });
    const meta = pointerEvent({ metaKey: true });
    expect(toToolPointers(ctrl, viewport, rect, false)[0]?.ctrlKey).toBe(true);
    expect(toToolPointers(meta, viewport, rect, false)[0]?.ctrlKey).toBe(false);
    expect(toToolPointers(ctrl, viewport, rect, true)[0]?.ctrlKey).toBe(false);
    expect(toToolPointers(meta, viewport, rect, true)[0]?.ctrlKey).toBe(true);
  });
});
