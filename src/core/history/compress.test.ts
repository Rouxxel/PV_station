import { describe, expect, it } from 'vitest';
import { updateLayer } from '../document/ops';
import type { Document } from '../document/types';
import { createAppStore, type AppStore } from '../../state/store';
import { newDocumentFromPixels } from '../../state/actions/documents';
import {
  bufferLayoutOf,
  commit,
  commitPixelCommand,
  historySettled,
  redo,
  undo,
} from '../../state/actions/history';
import { handleHistoryWorkerRequest, compressInWorker } from '../../state/historyWorker';
import {
  applyRect,
  compressSnapshot,
  decompressSnapshot,
  extractRect,
  restoreSnapshot,
  takeSnapshot,
  type BufferLayout,
  type PixelRect,
} from './compress';
import { DEFAULT_HISTORY_BUDGET_BYTES, HistoryBudget, HistoryStack, type Command } from './history';

/** Deterministic xorshift32 PRNG returning integers in [0, 2^32). */
function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

function randomBytes(length: number, seed: number): Uint8Array {
  const next = rng(seed);
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index++) out[index] = next() & 0xff;
  return out;
}

/** Photographic-like RGBA: smooth gradients with low-amplitude sensor-style noise, opaque. */
function photographic(width: number, height: number, seed: number): Uint8ClampedArray {
  const next = rng(seed);
  const out = new Uint8ClampedArray(width * height * 4);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    const gy = (y / height) * 255;
    for (let x = 0; x < width; x++) {
      const gx = (x / width) * 255;
      const noise = next();
      out[offset] = gx + ((noise & 0xf) - 8);
      out[offset + 1] = gy + (((noise >>> 4) & 0xf) - 8);
      out[offset + 2] = (gx + gy) / 2 + (((noise >>> 8) & 0xf) - 8);
      out[offset + 3] = 255;
      offset += 4;
    }
  }
  return out;
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

/** New array with `fn` applied to the colour channels (alpha kept) through a lookup table. */
function mapColour(pixels: Uint8ClampedArray, fn: (value: number) => number): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256).map((_, value) => fn(value));
  const out = new Uint8ClampedArray(pixels.length);
  for (let index = 0; index < pixels.length; index += 4) {
    out[index] = lut[pixels[index]!]!;
    out[index + 1] = lut[pixels[index + 1]!]!;
    out[index + 2] = lut[pixels[index + 2]!]!;
    out[index + 3] = pixels[index + 3]!;
  }
  return out;
}

describe('compressSnapshot / decompressSnapshot', () => {
  it('round-trips random bytes exactly', () => {
    const raw = randomBytes(100_003, 7);
    const packed = compressSnapshot(raw);
    expect(sameBytes(decompressSnapshot(packed, raw.length), raw)).toBe(true);
  });

  it('round-trips photographic-like pixels exactly and compresses them', () => {
    const raw = photographic(512, 384, 11);
    const packed = compressSnapshot(raw);
    expect(packed.length).toBeLessThan(raw.length);
    expect(sameBytes(decompressSnapshot(packed, raw.length), raw)).toBe(true);
  });

  it('round-trips an empty buffer and leaves the input untouched', () => {
    expect(decompressSnapshot(compressSnapshot(new Uint8Array(0)), 0)).toHaveLength(0);
    const raw = photographic(16, 16, 3);
    const copy = raw.slice();
    compressSnapshot(raw);
    expect(sameBytes(raw, copy)).toBe(true);
  });

  it('rejects a snapshot whose inflated size does not match', () => {
    const packed = compressSnapshot(randomBytes(1000, 1));
    expect(() => decompressSnapshot(packed, 999)).toThrow(RangeError);
    expect(() => decompressSnapshot(packed, 1001)).toThrow(RangeError);
    expect(() => decompressSnapshot(packed, -1)).toThrow(RangeError);
  });
});

describe('extractRect / applyRect', () => {
  const layout: BufferLayout = { width: 40, channels: 4 };

  it('cuts a rect out and pastes it back into a new array of the same type', () => {
    const buffer = photographic(40, 30, 5);
    const rect: PixelRect = { x: 7, y: 3, width: 20, height: 11 };
    const raw = extractRect(buffer, layout, rect);
    expect(raw).toHaveLength(20 * 11 * 4);
    expect(raw[0]).toBe(buffer[(3 * 40 + 7) * 4]);

    const blank = new Uint8ClampedArray(buffer.length);
    const pasted = applyRect(blank, layout, rect, raw);
    expect(pasted).toBeInstanceOf(Uint8ClampedArray);
    expect(pasted).not.toBe(blank);
    expect(blank.every((value) => value === 0)).toBe(true);
    expect(sameBytes(extractRect(pasted, layout, rect), raw)).toBe(true);
    // Pixels outside the rect keep the target's values.
    expect(pasted[0]).toBe(0);
    expect(sameBytes(applyRect(buffer, layout, rect, raw), buffer)).toBe(true);
  });

  it('round-trips 1-channel masks and full-buffer rects through snapshots', () => {
    const mask = randomBytes(33 * 17, 9);
    const maskLayout: BufferLayout = { width: 33, channels: 1 };
    const full: PixelRect = { x: 0, y: 0, width: 33, height: 17 };
    const snapshot = takeSnapshot('m', mask, maskLayout, full);
    expect(snapshot).toMatchObject({ bufferId: 'm', channels: 1, rect: full });
    const restored = restoreSnapshot(new Uint8Array(mask.length), 33, snapshot);
    expect(sameBytes(restored, mask)).toBe(true);
  });

  it('rejects rects outside the buffer and mismatched layouts', () => {
    const buffer = new Uint8Array(40 * 30 * 4);
    expect(() => extractRect(buffer, layout, { x: 30, y: 0, width: 11, height: 1 })).toThrow(
      RangeError,
    );
    expect(() => extractRect(buffer, layout, { x: 0, y: -1, width: 1, height: 1 })).toThrow(
      RangeError,
    );
    expect(() => extractRect(buffer, layout, { x: 0.5, y: 0, width: 1, height: 1 })).toThrow(
      RangeError,
    );
    expect(() =>
      extractRect(buffer, { width: 41, channels: 4 }, { x: 0, y: 0, width: 1, height: 1 }),
    ).toThrow(RangeError);
    const rect = { x: 0, y: 0, width: 2, height: 2 };
    expect(() => applyRect(buffer, layout, rect, new Uint8Array(15))).toThrow(RangeError);
  });
});

describe('history worker protocol', () => {
  it('compresses and decompresses through the request handler', () => {
    const raw = photographic(32, 32, 2);
    const packed = handleHistoryWorkerRequest({ id: 1, op: 'compress', data: new Uint8Array(raw) });
    expect(packed).toMatchObject({ id: 1, ok: true });
    if (!packed.ok) return;
    const unpacked = handleHistoryWorkerRequest({
      id: 2,
      op: 'decompress',
      data: packed.data,
      expectedLength: raw.length,
    });
    expect(unpacked.ok && sameBytes(unpacked.data, raw)).toBe(true);
  });

  it('reports errors instead of throwing', () => {
    const response = handleHistoryWorkerRequest({
      id: 3,
      op: 'decompress',
      data: compressSnapshot(new Uint8Array(10)),
      expectedLength: 4,
    });
    expect(response).toMatchObject({ id: 3, ok: false });
  });

  it('falls back to synchronous compression without Worker', async () => {
    expect(typeof Worker).toBe('undefined');
    const raw = randomBytes(5000, 4);
    const packed = await compressInWorker(raw.slice());
    expect(sameBytes(decompressSnapshot(packed, raw.length), raw)).toBe(true);
  });
});

describe('4K history budget', () => {
  it('keeps 50 brush strokes and 10 full-canvas operations under 1.5 GB', () => {
    const width = 3840;
    const height = 2160;
    const layout: BufferLayout = { width, channels: 4 };
    const full: PixelRect = { x: 0, y: 0, width, height };
    const stack = new HistoryStack();
    const budget = new HistoryBudget();
    budget.register('doc', stack);
    budget.setActive('doc');
    const record = (label: string, bytes: number): void => {
      const command: Command = { label, bytes, apply: (doc) => doc, revert: (doc) => doc };
      stack.push(command);
    };

    let canvas = photographic(width, height, 42);
    const next = rng(99);
    let strokeBytes = 0;
    for (let stroke = 0; stroke < 50; stroke++) {
      const size = 300;
      const rect: PixelRect = {
        x: next() % (width - size),
        y: next() % (height - size),
        width: size,
        height: size,
      };
      const before = extractRect(canvas, layout, rect);
      const after = before.slice();
      const colour = [next() & 0xff, next() & 0xff, next() & 0xff];
      // Soft round dab: blend the colour in with a radial falloff.
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const d = Math.hypot(x - size / 2, y - size / 2) / (size / 2);
          if (d >= 1) continue;
          const alpha = 1 - d * d;
          const offset = (y * size + x) * 4;
          for (let c = 0; c < 3; c++) {
            after[offset + c] = Math.round(after[offset + c]! * (1 - alpha) + colour[c]! * alpha);
          }
        }
      }
      const bytes = compressSnapshot(before).length + compressSnapshot(after).length;
      strokeBytes += bytes;
      record(`Brush ${stroke}`, bytes);
      canvas = applyRect(canvas, layout, rect, after);
    }

    // Whole-canvas operations that keep photographic content (the worst case for compression):
    // invert, rotate 180, brighten and darken, cycled; the last step is a flat Fill.
    const rotate180 = (pixels: Uint8ClampedArray): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(pixels.length);
      new Uint32Array(out.buffer).set(new Uint32Array(pixels.buffer).slice().reverse());
      return out;
    };
    const fill = (pixels: Uint8ClampedArray): Uint8ClampedArray =>
      new Uint8ClampedArray(new Uint32Array(pixels.length / 4).fill(0xffc8c8c8).buffer);
    const operations: ((pixels: Uint8ClampedArray) => Uint8ClampedArray)[] = [
      (pixels) => mapColour(pixels, (value) => 255 - value),
      rotate180,
      (pixels) => mapColour(pixels, (value) => value + 20),
      (pixels) => mapColour(pixels, (value) => value - 20),
    ];
    let beforeBytes = compressSnapshot(extractRect(canvas, layout, full)).length;
    let fullBytes = 0;
    for (let step = 0; step < 10; step++) {
      canvas = step === 9 ? fill(canvas) : operations[step % operations.length]!(canvas);
      const afterBytes = compressSnapshot(canvas).length;
      fullBytes += beforeBytes + afterBytes;
      record(`Canvas ${step}`, beforeBytes + afterBytes);
      beforeBytes = afterBytes;
    }

    expect(stack.undoCount).toBe(60);
    expect(budget.remaining('doc')).toBe(60);
    expect(budget.totalBytes).toBe(strokeBytes + fullBytes);
    expect(budget.totalBytes).toBeLessThan(DEFAULT_HISTORY_BUDGET_BYTES);
  }, 60_000);
});

describe('commitPixelCommand', () => {
  const WIDTH = 64;
  const HEIGHT = 48;

  function setup(): { store: AppStore; bufferId: string; layout: BufferLayout } {
    const store = createAppStore({ storage: null });
    const pixels = photographic(WIDTH, HEIGHT, 21);
    const id = newDocumentFromPixels(
      { name: 'Paint', width: WIDTH, height: HEIGHT, pixels },
      store,
    );
    const layer = store.getState().documents[id]!.doc.layers[0]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    const layout = bufferLayoutOf(store.getState().documents[id]!.doc, layer.buffer)!;
    return { store, bufferId: layer.buffer, layout };
  }

  function entry(store: AppStore) {
    const state = store.getState();
    return state.documents[state.activeDocumentId!]!;
  }

  function paint(before: Uint8ClampedArray, layout: BufferLayout, rect: PixelRect, seed: number) {
    const raw = randomBytes(rect.width * rect.height * layout.channels, seed);
    return applyRect(before, layout, rect, raw);
  }

  it('undoes and redoes pixel-exact, replacing the arrays each time', async () => {
    const { store, bufferId, layout } = setup();
    expect(layout).toEqual({ width: WIDTH, channels: 4 });
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const beforeCopy = before.slice();
    const rect = { x: 10, y: 5, width: 30, height: 20 };
    const after = paint(before, layout, rect, 77);
    const afterCopy = after.slice();
    const mapBefore = store.getState().bufferStore;

    const done = commitPixelCommand({ label: 'Brush', bufferId, rect, before, after }, store);
    // The store shows the new pixels before compression finishes.
    expect(store.getState().bufferStore.get(bufferId)).toBe(after);
    expect(store.getState().bufferStore).not.toBe(mapBefore);
    expect(entry(store).dirty).toBe(true);
    expect(await done).toBe(true);

    const history = entry(store).history;
    expect(history.undoLabel).toBe('Brush');
    const rawSize = rect.width * rect.height * 4;
    expect(history.bytes).toBeGreaterThan(0);
    expect(history.bytes).toBeLessThan(2 * rawSize + 200);

    expect(undo(store)).toBe(true);
    const undone = store.getState().bufferStore.get(bufferId)!;
    expect(undone).not.toBe(before);
    expect(undone).not.toBe(after);
    expect(sameBytes(undone, beforeCopy)).toBe(true);

    expect(redo(store)).toBe(true);
    const redone = store.getState().bufferStore.get(bufferId)!;
    expect(redone).not.toBe(undone);
    expect(redone).not.toBe(after);
    expect(sameBytes(redone, afterCopy)).toBe(true);

    // No array handed in or produced earlier was mutated.
    expect(sameBytes(before, beforeCopy)).toBe(true);
    expect(sameBytes(after, afterCopy)).toBe(true);
    expect(sameBytes(undone, beforeCopy)).toBe(true);
  });

  it('applies and reverts the doc change with the pixels', async () => {
    const { store, bufferId, layout } = setup();
    const layerId = entry(store).doc.layers[0]!.id;
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const rect = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
    const after = paint(before, layout, rect, 5);
    const docChange = {
      apply: (doc: Document) => updateLayer(doc, layerId, { name: 'Painted' }),
      revert: (doc: Document) => updateLayer(doc, layerId, { name: 'Paint' }),
    };
    await commitPixelCommand({ label: 'Fill', bufferId, rect, before, after, docChange }, store);
    expect(entry(store).doc.layers[0]!.name).toBe('Painted');
    undo(store);
    expect(entry(store).doc.layers[0]!.name).toBe('Paint');
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, before)).toBe(true);
    redo(store);
    expect(entry(store).doc.layers[0]!.name).toBe('Painted');
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, after)).toBe(true);
  });

  it('keeps edit order while a pixel push is pending', async () => {
    const { store, bufferId, layout } = setup();
    const layerId = entry(store).doc.layers[0]!.id;
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const rect = { x: 1, y: 1, width: 4, height: 4 };
    const after = paint(before, layout, rect, 8);
    const pending = commitPixelCommand({ label: 'Brush', bufferId, rect, before, after }, store);
    const rename: Command = {
      label: 'Rename',
      bytes: 0,
      apply: (doc) => updateLayer(doc, layerId, { name: 'Renamed' }),
      revert: (doc) => updateLayer(doc, layerId, { name: 'Paint' }),
    };
    expect(commit(rename, store)).toBe(true);
    await pending;
    await historySettled();
    expect(entry(store).history.undoLabels()).toEqual(['Brush', 'Rename']);
    expect(undo(store)).toBe(true);
    expect(entry(store).doc.layers[0]!.name).toBe('Paint');
    expect(undo(store)).toBe(true);
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, before)).toBe(true);
  });

  it('replaces the document entry when a queued push lands so subscribers re-render', async () => {
    const { store, bufferId, layout } = setup();
    const layerId = entry(store).doc.layers[0]!.id;
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const rect = { x: 2, y: 2, width: 6, height: 6 };
    const after = paint(before, layout, rect, 12);
    const seen: boolean[] = [];
    const unsubscribe = store.subscribe((state, prev) => {
      const id = state.activeDocumentId!;
      if (state.documents[id] !== prev.documents[id])
        seen.push(state.documents[id]!.history.canUndo);
    });
    const pending = commitPixelCommand({ label: 'Brush', bufferId, rect, before, after }, store);
    const painted = entry(store);
    expect(painted.history.canUndo).toBe(false);
    const rename: Command = {
      label: 'Rename',
      bytes: 0,
      apply: (doc) => updateLayer(doc, layerId, { name: 'Renamed' }),
      revert: (doc) => updateLayer(doc, layerId, { name: 'Paint' }),
    };
    commit(rename, store);
    const renamed = entry(store);
    await pending;
    await historySettled();
    unsubscribe();
    // Each landing push hands subscribers a fresh entry, after the step is on the stack.
    expect(entry(store)).not.toBe(painted);
    expect(entry(store)).not.toBe(renamed);
    expect(entry(store).history.undoLabels()).toEqual(['Brush', 'Rename']);
    expect(seen).toEqual([false, false, true, true]);
  });

  it('runs an undo issued while the push is pending once it lands', async () => {
    const { store, bufferId, layout } = setup();
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const beforeCopy = before.slice();
    const rect = { x: 3, y: 2, width: 12, height: 9 };
    const after = paint(before, layout, rect, 31);
    const pending = commitPixelCommand({ label: 'Brush', bufferId, rect, before, after }, store);
    // Queued, not dropped: true now, applied once the stroke is recorded.
    expect(undo(store)).toBe(true);
    expect(store.getState().bufferStore.get(bufferId)).toBe(after);
    await pending;
    await historySettled();
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, beforeCopy)).toBe(true);
    expect(entry(store).history.canUndo).toBe(false);
    expect(entry(store).history.redoLabel).toBe('Brush');
  });

  it('runs quick undos and redos after two strokes in request order', async () => {
    const { store, bufferId, layout } = setup();
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const beforeCopy = before.slice();
    const rectA = { x: 0, y: 0, width: 10, height: 10 };
    const rectB = { x: 20, y: 10, width: 15, height: 12 };
    const afterA = paint(before, layout, rectA, 41);
    const afterACopy = afterA.slice();
    const afterB = paint(afterA, layout, rectB, 42);
    const afterBCopy = afterB.slice();
    const a = commitPixelCommand(
      { label: 'A', bufferId, rect: rectA, before, after: afterA },
      store,
    );
    const b = commitPixelCommand(
      { label: 'B', bufferId, rect: rectB, before: afterA, after: afterB },
      store,
    );
    expect(undo(store)).toBe(true);
    expect(undo(store)).toBe(true);
    await Promise.all([a, b]);
    await historySettled();
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, beforeCopy)).toBe(true);
    expect(entry(store).history.canUndo).toBe(false);

    // Redo then undo again while another stroke is pending: everything stays in order.
    expect(redo(store)).toBe(true);
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, afterACopy)).toBe(true);
    expect(redo(store)).toBe(true);
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, afterBCopy)).toBe(true);
    const current = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const afterC = paint(current, layout, rectA, 43);
    const c = commitPixelCommand(
      { label: 'C', bufferId, rect: rectA, before: current, after: afterC },
      store,
    );
    expect(undo(store)).toBe(true);
    expect(redo(store)).toBe(true);
    expect(undo(store)).toBe(true);
    await c;
    await historySettled();
    expect(entry(store).history.undoLabels()).toEqual(['A', 'B']);
    expect(entry(store).history.redoLabel).toBe('C');
    expect(sameBytes(store.getState().bufferStore.get(bufferId)!, afterBCopy)).toBe(true);
  });

  it('drops a queued step whose document was closed before it ran', async () => {
    const { store, bufferId, layout } = setup();
    const before = store.getState().bufferStore.get(bufferId) as Uint8ClampedArray;
    const rect = { x: 0, y: 0, width: 4, height: 4 };
    const after = paint(before, layout, rect, 51);
    const pending = commitPixelCommand({ label: 'Brush', bufferId, rect, before, after }, store);
    expect(undo(store)).toBe(true);
    store.setState({ documents: {}, activeDocumentId: null });
    await pending;
    await historySettled();
    expect(store.getState().documents).toEqual({});
  });

  it('changes nothing without a document or for a rect outside the buffer', async () => {
    const empty = createAppStore({ storage: null });
    const pixels = new Uint8Array(16);
    const input = { label: 'x', bufferId: 'b', rect: { x: 0, y: 0, width: 1, height: 1 } };
    expect(await commitPixelCommand({ ...input, before: pixels, after: pixels }, empty)).toBe(
      false,
    );

    const { store, bufferId } = setup();
    const before = store.getState().bufferStore.get(bufferId)!;
    const state = store.getState();
    await expect(
      commitPixelCommand(
        {
          label: 'x',
          bufferId,
          rect: { x: 60, y: 0, width: 10, height: 1 },
          before,
          after: before.slice(),
        },
        store,
      ),
    ).rejects.toThrow(RangeError);
    expect(store.getState()).toBe(state);
  });
});

describe('dirty flag', () => {
  function setup(): { store: AppStore; id: string } {
    const store = createAppStore({ storage: null });
    const pixels = photographic(8, 8, 3);
    const id = newDocumentFromPixels({ name: 'Clean', width: 8, height: 8, pixels }, store);
    return { store, id };
  }

  const dirty = (store: AppStore, id: string) => store.getState().documents[id]!.dirty;

  function markClean(store: AppStore, id: string): void {
    const { documents } = store.getState();
    store.setState({ documents: { ...documents, [id]: { ...documents[id]!, dirty: false } } });
  }

  function renameCommand(name: string, marksDirty?: boolean): Command {
    return {
      label: `Rename ${name}`,
      bytes: 0,
      ...(marksDirty === undefined ? {} : { marksDirty }),
      apply: (doc) => ({ ...doc, name }),
      revert: (doc) => ({ ...doc, name: 'Clean' }),
    };
  }

  it('keeps a clean document clean through commit, undo and redo of a marksDirty: false step', () => {
    const { store, id } = setup();
    expect(dirty(store, id)).toBe(false);
    expect(commit(renameCommand('Selected', false), store)).toBe(true);
    expect(store.getState().documents[id]!.doc.name).toBe('Selected');
    expect(dirty(store, id)).toBe(false);
    expect(undo(store)).toBe(true);
    expect(store.getState().documents[id]!.doc.name).toBe('Clean');
    expect(dirty(store, id)).toBe(false);
    expect(redo(store)).toBe(true);
    expect(store.getState().documents[id]!.doc.name).toBe('Selected');
    expect(dirty(store, id)).toBe(false);
  });

  it('leaves an already dirty document dirty for a marksDirty: false step', () => {
    const { store, id } = setup();
    commit(renameCommand('Edited'), store);
    commit(renameCommand('Selected', false), store);
    expect(dirty(store, id)).toBe(true);
    undo(store);
    expect(dirty(store, id)).toBe(true);
  });

  it('marks the document dirty for a normal command on commit, undo and redo', () => {
    for (const marksDirty of [undefined, true]) {
      const { store, id } = setup();
      commit(renameCommand('Edited', marksDirty), store);
      expect(dirty(store, id)).toBe(true);
      markClean(store, id);
      undo(store);
      expect(dirty(store, id)).toBe(true);
      markClean(store, id);
      redo(store);
      expect(dirty(store, id)).toBe(true);
    }
  });

  it('keeps the flag for marksDirty: false steps queued behind a pending pixel push', async () => {
    const { store, id } = setup();
    const layer = store.getState().documents[id]!.doc.layers[0]!;
    if (layer.kind !== 'pixel') throw new Error('expected a pixel layer');
    const before = store.getState().bufferStore.get(layer.buffer)!;
    const after = before.slice();
    after[0] = 255 - after[0]!;
    const rect = { x: 0, y: 0, width: 1, height: 1 };
    const pending = commitPixelCommand(
      { label: 'Brush', bufferId: layer.buffer, rect, before, after },
      store,
    );
    // Pretend the pixel edit was saved while its push is still pending.
    markClean(store, id);
    expect(commit(renameCommand('Selected', false), store)).toBe(true);
    expect(dirty(store, id)).toBe(false);
    expect(undo(store)).toBe(true);
    expect(redo(store)).toBe(true);
    await pending;
    await historySettled();
    expect(store.getState().documents[id]!.history.undoLabels()).toEqual([
      'Brush',
      'Rename Selected',
    ]);
    expect(store.getState().documents[id]!.doc.name).toBe('Selected');
    expect(dirty(store, id)).toBe(false);
  });
});
