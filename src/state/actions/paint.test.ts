import { describe, expect, it } from 'vitest';
import {
  clipRect,
  dirtyRect,
  referenceStroke,
  strokeDabs,
  type Dab,
  type StrokePoint,
} from '../../core/brush/dabs';
import { createDocument } from '../../core/document/ops';
import { createEmptySelection, selectionFromAlpha } from '../../core/selection/selection';
import type { Document, PixelLayer } from '../../core/document/types';
import { stepBrushSize } from '../../tools/brush';
import type { StrokeParams, StrokeReadback, StrokeRenderer } from '../../tools/types';
import { createAppStore, type AppStore } from '../store';
import { openLoadedDocument } from './documents';
import { historySettled, redo, undo } from './history';
import {
  beginStroke,
  cancelStroke,
  endStroke,
  isStroking,
  selectionClip,
  strokeTo,
  type StrokeBrush,
} from './paint';

const W = 20;
const H = 12;

function layer(patch: Partial<PixelLayer> = {}): PixelLayer {
  return {
    id: 'L',
    kind: 'pixel',
    name: 'Layer',
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    buffer: 'buf-L',
    width: W,
    height: H,
    offsetX: 0,
    offsetY: 0,
    ...patch,
  };
}

function setup(patch: Partial<PixelLayer> = {}, fill = 0): AppStore {
  const store = createAppStore({ storage: null });
  const l = layer(patch);
  const doc: Document = {
    ...createDocument({ name: 'T', width: 40, height: 40 }),
    layers: [l],
    activeLayerId: l.id,
    selectedLayerIds: [l.id],
  };
  openLoadedDocument(
    {
      doc,
      name: 'T',
      filePath: 'C:/t.pvs',
      buffers: new Map([[l.buffer, new Uint8ClampedArray(l.width * l.height * 4).fill(fill)]]),
    },
    store,
  );
  return store;
}

/** CPU stand-in for the renderer's stroke session (`referenceStroke` is the GPU's oracle). */
class FakeStrokes implements StrokeRenderer {
  dabs: Dab[] = [];
  params: StrokeParams | null = null;
  bufferId: string | null = null;
  cancelled = 0;

  constructor(private readonly store: AppStore) {}

  beginStroke(bufferId: string, params: StrokeParams): boolean {
    this.bufferId = bufferId;
    this.params = params;
    this.dabs = [];
    return true;
  }

  addStrokeDabs(dabs: readonly Dab[]): void {
    this.dabs.push(...dabs);
  }

  endStroke(): StrokeReadback | null {
    const data = this.store.getState().bufferStore.get(this.bufferId!)!;
    const rect = clipRect(dirtyRect(this.dabs), W, H);
    if (!rect || !this.params) return null;
    const out = referenceStroke({ width: W, height: H, channels: 4, data }, this.dabs, this.params);
    const pixels = new Uint8ClampedArray(rect.width * rect.height * 4);
    for (let y = 0; y < rect.height; y++) {
      const start = ((rect.y + y) * W + rect.x) * 4;
      pixels.set(out.subarray(start, start + rect.width * 4), y * rect.width * 4);
    }
    return { rect, pixels };
  }

  cancelStroke(): void {
    this.cancelled++;
  }
}

const BRUSH: StrokeBrush = {
  size: 4,
  hardness: 1,
  opacity: 1,
  flow: 1,
  pressureSize: false,
  pressureOpacity: false,
};

function buffer(store: AppStore): Uint8ClampedArray {
  return store.getState().bufferStore.get('buf-L') as Uint8ClampedArray;
}

function history(store: AppStore) {
  const state = store.getState();
  return state.documents[state.activeDocumentId!]!.history;
}

const LINE: StrokePoint[] = [
  { x: 3, y: 6, pressure: 1 },
  { x: 15, y: 6, pressure: 1 },
];

describe('paint strokes', () => {
  it('paints the colour, records one history step and undoes/redoes exactly', async () => {
    const store = setup();
    const strokes = new FakeStrokes(store);
    const original = buffer(store);
    expect(
      beginStroke({ renderer: strokes, mode: 'paint', brush: BRUSH, color: [255, 0, 0], store }),
    ).toBe(true);
    expect(isStroking()).toBe(true);
    strokeTo([LINE[0]!]);
    strokeTo([LINE[1]!]);
    expect(await endStroke()).toBe(true);
    await historySettled();

    const painted = buffer(store);
    expect(painted).not.toBe(original);
    const i = (6 * W + 9) * 4;
    expect([...painted.subarray(i, i + 4)]).toEqual([255, 0, 0, 255]);
    const expected = referenceStroke(
      { width: W, height: H, channels: 4, data: original },
      strokeDabs(LINE, { ...BRUSH, spacing: 0.1 }),
      { hardness: 1, opacity: 1, mode: 'paint', color: [255, 0, 0] },
    );
    expect(painted).toEqual(expected);
    expect(history(store).canUndo).toBe(true);

    expect(undo(store)).toBe(true);
    expect(buffer(store)).toEqual(original);
    expect(undo(store)).toBe(false);
    expect(redo(store)).toBe(true);
    expect(buffer(store)).toEqual(painted);
  });

  it('erases to transparency', async () => {
    const store = setup({}, 255);
    expect(
      beginStroke({
        renderer: new FakeStrokes(store),
        mode: 'erase',
        brush: BRUSH,
        color: [0, 0, 0],
        store,
      }),
    ).toBe(true);
    strokeTo(LINE);
    await endStroke();
    const i = (6 * W + 9) * 4 + 3;
    expect(buffer(store)[i]).toBe(0);
    expect(buffer(store)[3]).toBe(255);
  });

  it('translates document points by the layer offset', async () => {
    const store = setup({ offsetX: 10, offsetY: 5 });
    const strokes = new FakeStrokes(store);
    beginStroke({ renderer: strokes, mode: 'paint', brush: BRUSH, color: [0, 0, 0], store });
    strokeTo([{ x: 13, y: 11, pressure: 1 }]);
    expect(strokes.dabs[0]).toMatchObject({ x: 3, y: 6 });
    cancelStroke();
    expect(strokes.cancelled).toBe(1);
  });

  it('scales dab size with pressure only when pressure→size is on', () => {
    const store = setup();
    const sizes = (pressureSize: boolean) => {
      const strokes = new FakeStrokes(store);
      beginStroke({
        renderer: strokes,
        mode: 'paint',
        brush: { ...BRUSH, size: 10, pressureSize },
        color: [0, 0, 0],
        store,
      });
      strokeTo([{ x: 5, y: 5, pressure: 0.3 }]);
      cancelStroke();
      return strokes.dabs[0]!.size;
    };
    expect(sizes(true)).toBeCloseTo(3);
    expect(sizes(false)).toBe(10);
  });

  it.each([
    ['locked', { locked: true }],
    ['hidden', { visible: false }],
  ] as const)('refuses a %s layer without touching it', async (_name, patch) => {
    const store = setup(patch);
    const before = buffer(store);
    const strokes = new FakeStrokes(store);
    expect(
      beginStroke({ renderer: strokes, mode: 'paint', brush: BRUSH, color: [0, 0, 0], store }),
    ).toBe(false);
    strokeTo(LINE);
    expect(await endStroke()).toBe(false);
    expect(buffer(store)).toBe(before);
    expect(strokes.bufferId).toBeNull();
    expect(history(store).canUndo).toBe(false);
  });

  it('refuses without a stroke-capable renderer', () => {
    const store = setup();
    expect(
      beginStroke({ renderer: {}, mode: 'paint', brush: BRUSH, color: [0, 0, 0], store }),
    ).toBe(false);
  });

  it('records nothing for a stroke that changes no pixel', async () => {
    const store = setup();
    beginStroke({
      renderer: new FakeStrokes(store),
      mode: 'erase',
      brush: BRUSH,
      color: [0, 0, 0],
      store,
    });
    strokeTo(LINE);
    expect(await endStroke()).toBe(false);
    expect(history(store).canUndo).toBe(false);
  });
});

describe('stepBrushSize', () => {
  it('follows the Photoshop size steps and clamps to 1–2500 px', () => {
    expect(stepBrushSize(1, -1)).toBe(1);
    expect(stepBrushSize(1, 1)).toBe(2);
    expect(stepBrushSize(9, 1)).toBe(10);
    expect(stepBrushSize(10, 1)).toBe(20);
    expect(stepBrushSize(10, -1)).toBe(9);
    expect(stepBrushSize(15, 1)).toBe(20);
    expect(stepBrushSize(15, -1)).toBe(10);
    expect(stepBrushSize(100, 1)).toBe(125);
    expect(stepBrushSize(125, -1)).toBe(100);
    expect(stepBrushSize(300, 1)).toBe(400);
    expect(stepBrushSize(1000, 1)).toBe(1250);
    expect(stepBrushSize(2500, 1)).toBe(2500);
    expect(stepBrushSize(2400, 1)).toBe(2500);
  });
});

describe('selection-aware strokes', () => {
  function withSelection(store: AppStore, alpha: Uint8Array): void {
    const state = store.getState();
    const id = state.activeDocumentId!;
    const entry = state.documents[id]!;
    store.setState({
      documents: {
        ...state.documents,
        [id]: { ...entry, doc: { ...entry.doc, selection: selectionFromAlpha(40, 40, alpha) } },
      },
    });
  }

  it('cuts the document selection out in the layer pixels (offset applied)', () => {
    const alpha = new Uint8Array(40 * 40);
    alpha[5 * 40 + 7] = 200;
    alpha[0] = 9;
    const selection = selectionFromAlpha(40, 40, alpha);
    const clip = selectionClip(selection, { width: 4, height: 3, offsetX: 6, offsetY: 4 });
    expect(clip.length).toBe(12);
    expect(clip[1 * 4 + 1]).toBe(200);
    expect(clip.reduce((a, b) => a + b, 0)).toBe(200);
    // Off the document: unselected.
    const off = selectionClip(selection, { width: 3, height: 3, offsetX: -2, offsetY: -2 });
    expect(Array.from(off)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 9]);
    // Document-sized at 0,0: shares the array.
    expect(selectionClip(selection, { width: 40, height: 40, offsetX: 0, offsetY: 0 })).toBe(alpha);
  });

  it('passes the clip to the renderer and leaves unselected pixels unchanged', async () => {
    const store = setup({ offsetX: 2, offsetY: 1 });
    const alpha = new Uint8Array(40 * 40);
    // Document columns 0..9 selected (layer columns 0..7).
    for (let y = 0; y < 40; y++) alpha.fill(255, y * 40, y * 40 + 10);
    withSelection(store, alpha);
    const strokes = new FakeStrokes(store);
    expect(
      beginStroke({ renderer: strokes, mode: 'paint', brush: BRUSH, color: [255, 0, 0], store }),
    ).toBe(true);
    expect(strokes.params?.clip?.length).toBe(W * H);
    strokeTo(LINE.map((p) => ({ ...p, x: p.x + 2, y: p.y + 1 })));
    expect(await endStroke()).toBe(true);
    const after = buffer(store);
    for (let x = 0; x < W; x++) {
      const a = after[(6 * W + x) * 4 + 3]!;
      if (x >= 8) expect(a).toBe(0);
    }
    expect(after[(6 * W + 5) * 4 + 3]).toBe(255);
  });

  it('passes no clip without a selection (empty selections included)', () => {
    const store = setup();
    const state = store.getState();
    const id = state.activeDocumentId!;
    const entry = state.documents[id]!;
    store.setState({
      documents: {
        ...state.documents,
        [id]: { ...entry, doc: { ...entry.doc, selection: createEmptySelection(40, 40) } },
      },
    });
    const strokes = new FakeStrokes(store);
    beginStroke({ renderer: strokes, mode: 'paint', brush: BRUSH, color: [255, 0, 0], store });
    expect(strokes.params?.clip).toBeUndefined();
    cancelStroke();
  });
});
