import { describe, expect, it } from 'vitest';
import { selectionFromAlpha } from '../core/selection/selection';
import { selectionOutline } from '../render/passes/selection.pass';
import { marqueeMode, marqueeRect, type MarqueeGeometry } from './marquee';

const NORMAL: MarqueeGeometry = {
  style: 'normal',
  ratioWidth: 1,
  ratioHeight: 1,
  sizeWidth: 10,
  sizeHeight: 5,
  constrain: false,
  fromCentre: false,
};

describe('marqueeRect', () => {
  it('normalises drags in any direction', () => {
    expect(marqueeRect({ x: 10, y: 10 }, { x: 4, y: 13 }, NORMAL)).toEqual({
      x: 4,
      y: 10,
      width: 6,
      height: 3,
    });
  });

  it('constrains to a square and draws from the centre', () => {
    const g = { ...NORMAL, constrain: true };
    expect(marqueeRect({ x: 0, y: 0 }, { x: 5, y: -2 }, g)).toEqual({
      x: 0,
      y: -5,
      width: 5,
      height: 5,
    });
    expect(
      marqueeRect({ x: 10, y: 10 }, { x: 13, y: 12 }, { ...NORMAL, fromCentre: true }),
    ).toEqual({ x: 7, y: 8, width: 6, height: 4 });
  });

  it('applies fixed ratio and fixed size styles', () => {
    const ratio = { ...NORMAL, style: 'ratio' as const, ratioWidth: 2, ratioHeight: 1 };
    expect(marqueeRect({ x: 0, y: 0 }, { x: 4, y: 4 }, ratio)).toEqual({
      x: 0,
      y: 0,
      width: 8,
      height: 4,
    });
    const size = { ...NORMAL, style: 'size' as const };
    expect(marqueeRect({ x: 0, y: 0 }, { x: 3, y: 4 }, size)).toEqual({
      x: 3,
      y: 4,
      width: 10,
      height: 5,
    });
    expect(marqueeRect({ x: 0, y: 0 }, { x: 20, y: 20 }, { ...size, fromCentre: true })).toEqual({
      x: 15,
      y: 18,
      width: 10,
      height: 5,
    });
  });
});

describe('marqueeMode', () => {
  it('maps drag-start modifiers to modes only when a selection exists', () => {
    expect(marqueeMode('new', true, false, true)).toEqual({
      mode: 'add',
      usedShift: true,
      usedAlt: false,
    });
    expect(marqueeMode('new', false, true, true).mode).toBe('subtract');
    expect(marqueeMode('new', true, true, true).mode).toBe('intersect');
    expect(marqueeMode('add', true, true, false)).toEqual({
      mode: 'add',
      usedShift: false,
      usedAlt: false,
    });
  });
});

describe('selectionOutline', () => {
  it('outlines a rectangle with four merged edges', () => {
    const alpha = new Uint8Array(5 * 4);
    for (let y = 1; y < 3; y++) for (let x = 1; x < 4; x++) alpha[y * 5 + x] = 255;
    const outline = Array.from(selectionOutline(selectionFromAlpha(5, 4, alpha)));
    expect(outline).toEqual([1, 1, 4, 1, 1, 3, 4, 3, 1, 1, 1, 3, 4, 1, 4, 3]);
  });

  it('uses the 50 % level and returns nothing for an empty selection', () => {
    const alpha = new Uint8Array([127, 128, 0, 0]);
    expect(Array.from(selectionOutline(selectionFromAlpha(2, 2, alpha)))).toEqual([
      1, 0, 2, 0, 1, 1, 2, 1, 1, 0, 1, 1, 2, 0, 2, 1,
    ]);
    expect(selectionOutline(selectionFromAlpha(2, 2, new Uint8Array(4))).length).toBe(0);
  });
});
