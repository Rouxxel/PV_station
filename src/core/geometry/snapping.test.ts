import { describe, expect, it } from 'vitest';
import { createDocument } from '../document/ops';
import type { Document } from '../document/types';
import { groupLayer, pixelLayer } from '../../test/fixtures/compositing/builders';
import {
  DEFAULT_SNAP_THRESHOLD_SCREEN_PX,
  snapPoint,
  snapRect,
  snapTargets,
  snapThresholdDocPx,
  snapValue,
  type SnapTarget,
} from './snapping';

const x = (position: number, kind: SnapTarget['kind'] = 'guide'): SnapTarget => ({
  axis: 'x',
  position,
  kind,
});
const y = (position: number, kind: SnapTarget['kind'] = 'guide'): SnapTarget => ({
  axis: 'y',
  position,
  kind,
});

describe('snap threshold', () => {
  it('is 6 screen px converted to document px through the zoom', () => {
    expect(DEFAULT_SNAP_THRESHOLD_SCREEN_PX).toBe(6);
    expect(snapThresholdDocPx({ zoom: 1 })).toBe(6);
    expect(snapThresholdDocPx({ zoom: 0.25 })).toBe(24);
    expect(snapThresholdDocPx({ zoom: 4 })).toBe(1.5);
    // zoom is device px per document px: at DPR 2 and zoom 2 one screen px is one document px.
    expect(snapThresholdDocPx({ zoom: 2, devicePixelRatio: 2 })).toBe(6);
    expect(snapThresholdDocPx({ zoom: 1, thresholdScreenPx: 10 })).toBe(10);
    expect(snapThresholdDocPx({ zoom: 0 })).toBe(0);
  });
});

describe('snapValue', () => {
  const targets = [x(100), x(130), y(50)];

  it.each([
    // [zoom, inside threshold, beyond threshold] in document px from the target at 100.
    [0.25, 24, 24.5],
    [1, 6, 6.5],
    [4, 1.5, 1.6],
  ])('at zoom %s snaps within the scaled threshold and not beyond', (zoom, inside, beyond) => {
    expect(snapValue(100 - inside, 'x', targets, { zoom })).toEqual({
      value: 100,
      target: targets[0],
    });
    expect(snapValue(100 - beyond, 'x', targets, { zoom })).toEqual({
      value: 100 - beyond,
      target: null,
    });
  });

  it('picks the nearest target in reach', () => {
    // At zoom 0.25 both 100 and 130 are within 24 px of 118; 130 is nearer.
    expect(snapValue(118, 'x', targets, { zoom: 0.25 }).value).toBe(130);
    expect(snapValue(112, 'x', targets, { zoom: 0.25 }).value).toBe(100);
    // An equal distance keeps the earlier target.
    expect(snapValue(115, 'x', targets, { zoom: 0.25 }).target).toBe(targets[0]);
  });

  it('only looks at targets on its own axis', () => {
    expect(snapValue(50, 'x', targets, { zoom: 1 }).target).toBeNull();
    expect(snapValue(52, 'y', targets, { zoom: 1 })).toEqual({ value: 50, target: targets[2] });
  });

  it('returns the input when snapping is disabled', () => {
    expect(snapValue(99, 'x', targets, { zoom: 1, enabled: false })).toEqual({
      value: 99,
      target: null,
    });
    expect(snapPoint({ x: 99, y: 51 }, targets, { zoom: 1, enabled: false })).toEqual({
      x: 99,
      y: 51,
      targetX: null,
      targetY: null,
    });
  });
});

describe('snapPoint', () => {
  it('snaps x and y independently', () => {
    const targets = [x(100), y(50)];
    expect(snapPoint({ x: 103, y: 80 }, targets, { zoom: 1 })).toEqual({
      x: 100,
      y: 80,
      targetX: targets[0],
      targetY: null,
    });
    expect(snapPoint({ x: 200, y: 47 }, targets, { zoom: 1 })).toEqual({
      x: 200,
      y: 50,
      targetX: null,
      targetY: targets[1],
    });
    expect(snapPoint({ x: 101, y: 49 }, targets, { zoom: 1 })).toMatchObject({ x: 100, y: 50 });
  });
});

describe('snapRect', () => {
  it('moves the edge or centre nearest to a target onto it', () => {
    const targets = [x(100), y(200)];
    // Right edge 98 → 100 (+2); centre y 197 → 200 (+3).
    expect(snapRect({ x: 58, y: 187, width: 40, height: 20 }, targets, { zoom: 1 })).toEqual({
      dx: 2,
      dy: 3,
      targetX: targets[0],
      targetY: targets[1],
    });
    expect(snapRect({ x: 0, y: 0, width: 10, height: 10 }, targets, { zoom: 1 })).toEqual({
      dx: 0,
      dy: 0,
      targetX: null,
      targetY: null,
    });
  });

  it('can restrict box snapping to the edges', () => {
    const targets = [x(100)];
    const rect = { x: 75, y: 0, width: 40, height: 10 };
    // The centre at 95 would reach x = 100, but neither edge is within range.
    expect(snapRect(rect, targets, { zoom: 1 }).targetX).toBe(targets[0]);
    expect(snapRect(rect, targets, { zoom: 1, rectCentre: false })).toEqual({
      dx: 0,
      dy: 0,
      targetX: null,
      targetY: null,
    });
  });
});

describe('snapTargets', () => {
  function sample(): Document {
    const doc = createDocument({ name: 'T', width: 101, height: 60, id: 'doc' });
    return {
      ...doc,
      guides: [{ id: 'g1', axis: 'x', position: 33.5 }],
      layers: [
        pixelLayer('a', { offsetX: 10, offsetY: 20, width: 30, height: 10 }),
        pixelLayer('hidden', { visible: false, offsetX: 70, width: 4, height: 4 }),
        { ...groupLayer('g', [pixelLayer('b', { offsetX: 5, width: 2, height: 2 })]) },
        {
          ...groupLayer('off', [pixelLayer('c', { offsetX: 90, width: 2, height: 2 })]),
          visible: false,
        },
      ],
      selection: {
        width: 101,
        height: 60,
        alpha: new Uint8Array(101 * 60),
        bounds: { x: 40, y: 41, width: 2, height: 3 },
      },
    };
  }

  const positions = (targets: SnapTarget[], kind: SnapTarget['kind'], axis: 'x' | 'y') =>
    targets.filter((t) => t.kind === kind && t.axis === axis).map((t) => t.position);

  it('collects guides, document edges and centre, visible layer bounds and the selection', () => {
    const targets = snapTargets(sample());
    expect(targets[0]).toEqual({ axis: 'x', position: 33.5, kind: 'guide', sourceId: 'g1' });
    expect(positions(targets, 'document', 'x')).toEqual([0, 50.5, 101]);
    expect(positions(targets, 'document', 'y')).toEqual([0, 30, 60]);
    expect(positions(targets, 'layer', 'x')).toEqual([10, 25, 40, 5, 6, 7]);
    expect(positions(targets, 'layer', 'y')).toEqual([20, 25, 30, 0, 1, 2]);
    expect(positions(targets, 'selection', 'x')).toEqual([40, 41, 42]);
    expect(positions(targets, 'selection', 'y')).toEqual([41, 42.5, 44]);
  });

  it('leaves out excluded guides and layers and switched-off kinds', () => {
    const targets = snapTargets(sample(), {
      excludeGuideIds: ['g1'],
      excludeLayerIds: ['a'],
      selection: false,
    });
    expect(positions(targets, 'guide', 'x')).toEqual([]);
    expect(positions(targets, 'layer', 'x')).toEqual([5, 6, 7]);
    expect(positions(targets, 'selection', 'x')).toEqual([]);
    expect(snapTargets(sample(), { guides: false, document: false, layers: false })).toHaveLength(
      6,
    );
  });

  it('uses custom layer bounds when given', () => {
    const targets = snapTargets(sample(), {
      guides: false,
      document: false,
      selection: false,
      layerBounds: (layer) => (layer.id === 'a' ? { x: 12, y: 22, width: 4, height: 2 } : null),
    });
    expect(positions(targets, 'layer', 'x')).toEqual([12, 14, 16]);
  });

  it('snaps to the document centre of an odd-sized document', () => {
    const targets = snapTargets(sample(), { layers: false, selection: false, guides: false });
    expect(snapValue(52, 'x', targets, { zoom: 1 })).toMatchObject({ value: 50.5 });
  });
});
