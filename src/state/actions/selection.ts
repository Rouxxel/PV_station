// Selection commands on the active document (PRD §2.4): set (marquee/lasso/wand results), Select
// All, Deselect, Reselect, Inverse and Select > Modify (Expand, Contract, Smooth, Feather, Border).
//
// - The selection lives on `Document.selection` (document-sized 8-bit coverage, null = nothing
//   selected; an empty result is stored as null). Every change is ONE undoable command recorded
//   through `commit`, like Photoshop's history states.
// - Selection is not saved in `.pvs`, so selection commands set `marksDirty: false`: committing,
//   undoing or redoing a selection step never changes the document's dirty flag.
// - Reselect memory: Deselect remembers the selection it removed, per document. It is keyed by
//   the document's history stack in a WeakMap (not a store field), so it goes away with the
//   document.
// - Quick Mask (Q): entering turns the selection (none = everything masked) into an editable,
//   document-sized 8-bit buffer; Brush/Eraser strokes paint it (`paint.ts`) and leaving makes it
//   the selection again. Entering, every stroke and leaving are history steps (`marksDirty:
//   false`) whose apply/revert switch the mode and the buffer, so undo/redo always land in the
//   mode the step was made in. The buffer is keyed by the history stack like Reselect memory:
//   per document, kept while switching documents, gone when the document closes.
// - Selection commands in Quick Mask: marquee/lasso/wand shapes, Select All, Deselect, Reselect,
//   Inverse and Select > Modify edit the Quick Mask buffer instead of the hidden selection
//   (Select All = all white, Deselect = all black, Inverse = the buffer inverted, shapes combine
//   with the buffer as the base selection). Each is one whole-buffer step (`marksDirty: false`),
//   so leaving Quick Mask turns the result into the selection.

import {
  combine,
  createFullSelection,
  feather,
  invert,
  isEmpty,
  MAX_FEATHER_RADIUS,
  selectionFromAlpha,
  type SelectionMode,
} from '../../core/selection/selection';
import {
  border,
  contract,
  expand,
  MAX_BORDER_WIDTH,
  MAX_MODIFY_RADIUS,
  smooth,
} from '../../core/selection/morphology';
import type { BufferId, Document, Rect, Selection } from '../../core/document/types';
import type { Command, HistoryStack } from '../../core/history/history';
import { getAppStore, type AppState, type AppStore, type DocumentEntry } from '../store';
import { commit } from './history';

const reselectMemory = new WeakMap<HistoryStack, Selection>();

/** Quick Mask buffer per document (history stack): present = Quick Mask on. Never mutated. */
const quickMasks = new WeakMap<HistoryStack, Uint8Array>();

function quickMaskOf(entry: DocumentEntry | undefined): Uint8Array | null {
  if (!entry) return null;
  const alpha = quickMasks.get(entry.history);
  return alpha && alpha.length === entry.doc.width * entry.doc.height ? alpha : null;
}

function activeEntry(store: AppStore): [string, DocumentEntry] | null {
  const { activeDocumentId, documents } = store.getState();
  if (activeDocumentId === null) return null;
  const entry = documents[activeDocumentId];
  return entry ? [activeDocumentId, entry] : null;
}

function fitsDocument(selection: Selection, doc: Document): boolean {
  return (
    selection.width === doc.width &&
    selection.height === doc.height &&
    selection.alpha.length === doc.width * doc.height
  );
}

/** The active document's selection when it has one of the document's size, else null. */
export function activeSelection(doc: Document | null | undefined): Selection | null {
  const selection = doc?.selection ?? null;
  if (!doc || !selection || isEmpty(selection) || !fitsDocument(selection, doc)) return null;
  return selection;
}

/**
 * The selection the selection commands work on: in Quick Mask the buffer read as a selection,
 * otherwise the document's selection (null = nothing selected).
 */
function currentSelection(entry: DocumentEntry | undefined): Selection | null {
  if (!entry) return null;
  const quickMask = quickMaskOf(entry);
  if (!quickMask) return activeSelection(entry.doc);
  const selection = selectionFromAlpha(entry.doc.width, entry.doc.height, quickMask);
  return isEmpty(selection) ? null : selection;
}

/**
 * Replaces the active document's whole Quick Mask buffer with `next` as one step labelled
 * `label`. Returns false outside Quick Mask, for a wrong size or when nothing would change.
 */
function commitQuickMaskBuffer(label: string, next: Uint8Array, store: AppStore): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const { history } = active[1];
  const before = quickMaskOf(active[1]);
  if (!before || next.length !== before.length || sameAlpha(before, next)) return false;
  return commit(
    {
      label,
      bytes: next.byteLength,
      // Quick Mask is part of the selection, which is never saved.
      marksDirty: false,
      apply: (d) => {
        quickMasks.set(history, next);
        return d;
      },
      revert: (d) => {
        quickMasks.set(history, before);
        return d;
      },
    },
    store,
  );
}

/** A command that swaps the document's selection between `before` and `after`. */
function selectionCommand(label: string, before: Selection | null, after: Selection | null) {
  const command: Command = {
    label,
    // Each selection array is retained by the command that introduced it.
    bytes: after?.alpha.byteLength ?? 0,
    // Selection is never saved, so its steps keep the dirty flag as it was.
    marksDirty: false,
    apply: (doc) => ({ ...doc, selection: after }),
    revert: (doc) => ({ ...doc, selection: before }),
  };
  return command;
}

/**
 * Replaces the active document's selection with `next` (null or an empty selection = nothing
 * selected) as one undoable step labelled `label`; in Quick Mask `next` becomes the Quick Mask
 * buffer instead (nothing selected = all black). Returns false, recording nothing, when no
 * document is open, `next` does not have the document's size, or nothing would change.
 */
export function setSelection(
  next: Selection | null,
  label = 'Set Selection',
  store: AppStore = getAppStore(),
): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const entry = active[1];
  const after = next && !isEmpty(next) ? next : null;
  if (after && !fitsDocument(after, entry.doc)) return false;
  if (quickMaskOf(entry)) {
    const { width, height } = entry.doc;
    return commitQuickMaskBuffer(
      label,
      after ? after.alpha : new Uint8Array(width * height),
      store,
    );
  }
  const before = entry.doc.selection ?? null;
  if (before === after || (before === null && after === null)) return false;
  return commit(selectionCommand(label, before, after), store);
}

/**
 * Feathers `shape` by `featherRadius` document px and combines it into the active document's
 * selection with `mode`, as one step labelled `label` (e.g. `Rectangular Marquee`).
 */
export function applySelectionShape(
  shape: Selection,
  mode: SelectionMode,
  featherRadius: number,
  label: string,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const doc = active[1].doc;
  if (!fitsDocument(shape, doc)) return false;
  const feathered = featherRadius > 0 ? feather(shape, featherRadius) : shape;
  return setSelection(combine(currentSelection(active[1]), feathered, mode), label, store);
}

/** Select All (Ctrl+A): the whole canvas. */
export function selectAll(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const { width, height } = active[1].doc;
  if (width === 0 || height === 0) return false;
  return setSelection(createFullSelection(width, height), 'Select All', store);
}

/** Deselect (Ctrl+D): removes the selection and remembers it for Reselect. */
export function deselect(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const [, entry] = active;
  const current = quickMaskOf(entry) ? currentSelection(entry) : (entry.doc.selection ?? null);
  if (!current) return false;
  if (!setSelection(null, 'Deselect', store)) return false;
  if (!isEmpty(current)) reselectMemory.set(entry.history, current);
  return true;
}

function rememberedSelection(entry: DocumentEntry | undefined): Selection | null {
  if (!entry) return null;
  const remembered = reselectMemory.get(entry.history);
  return remembered && fitsDocument(remembered, entry.doc) ? remembered : null;
}

/** Reselect (Ctrl+Shift+D): restores the selection the last Deselect removed. */
export function reselect(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const remembered = rememberedSelection(active[1]);
  if (!remembered) return false;
  return setSelection(remembered, 'Reselect', store);
}

/** Inverse (Ctrl+Shift+I): selects what was not selected. */
export function invertSelection(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const quickMask = quickMaskOf(active[1]);
  if (quickMask) {
    const inverted = new Uint8Array(quickMask.length);
    for (let i = 0; i < quickMask.length; i++) inverted[i] = 255 - quickMask[i]!;
    return commitQuickMaskBuffer('Inverse', inverted, store);
  }
  const current = activeSelection(active[1].doc);
  if (!current) return false;
  return setSelection(invert(current), 'Inverse', store);
}

// ------------------------------------------------------------------ Select > Modify

export type ModifyKind = 'expand' | 'contract' | 'smooth' | 'feather' | 'border';

export interface ModifySpec {
  /** Menu label (without the ellipsis) and dialog title. */
  label: string;
  /** History step label. */
  historyLabel: string;
  /** PRD range, document px. */
  min: number;
  max: number;
  /** Decimals accepted (feather radius may be fractional). */
  decimals: number;
}

export const MODIFY_SPECS: Readonly<Record<ModifyKind, ModifySpec>> = {
  expand: {
    label: 'Expand',
    historyLabel: 'Expand Selection',
    min: 1,
    max: MAX_MODIFY_RADIUS,
    decimals: 0,
  },
  contract: {
    label: 'Contract',
    historyLabel: 'Contract Selection',
    min: 1,
    max: MAX_MODIFY_RADIUS,
    decimals: 0,
  },
  smooth: {
    label: 'Smooth',
    historyLabel: 'Smooth Selection',
    min: 1,
    max: MAX_MODIFY_RADIUS,
    decimals: 0,
  },
  feather: {
    label: 'Feather',
    historyLabel: 'Feather Selection',
    min: 0,
    max: MAX_FEATHER_RADIUS,
    decimals: 1,
  },
  border: {
    label: 'Border',
    historyLabel: 'Border Selection',
    min: 1,
    max: MAX_BORDER_WIDTH,
    decimals: 0,
  },
};

/** `selection` modified by `kind` with `amount` px (already validated), as a new selection. */
export function modifiedSelection(
  selection: Selection,
  kind: ModifyKind,
  amount: number,
): Selection {
  const { width, height, alpha } = selection;
  switch (kind) {
    case 'expand':
      return selectionFromAlpha(width, height, expand(alpha, width, height, amount));
    case 'contract':
      return selectionFromAlpha(width, height, contract(alpha, width, height, amount));
    case 'smooth':
      return selectionFromAlpha(width, height, smooth(alpha, width, height, amount));
    case 'border':
      return selectionFromAlpha(width, height, border(alpha, width, height, amount));
    case 'feather':
      return feather(selection, amount);
  }
}

/**
 * Select > Modify: applies `kind` with `amount` px (clamped to the PRD range, rounded to the
 * accepted decimals) to the active selection as one undoable step (`Expand Selection`, …).
 * Returns false, recording nothing, without a selection or when the result is unchanged.
 */
export function modifySelection(
  kind: ModifyKind,
  amount: number,
  store: AppStore = getAppStore(),
): boolean {
  const spec = MODIFY_SPECS[kind];
  if (!spec || !Number.isFinite(amount)) return false;
  const active = activeEntry(store);
  if (!active) return false;
  const current = currentSelection(active[1]);
  if (!current) return false;
  const scale = 10 ** spec.decimals;
  const value = Math.min(spec.max, Math.max(spec.min, Math.round(amount * scale) / scale));
  const next = modifiedSelection(current, kind, value);
  if (sameAlpha(current.alpha, next.alpha)) return false;
  return setSelection(next, spec.historyLabel, store);
}

function sameAlpha(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ------------------------------------------------------------------ menu enabled states

function entryOf(state: AppState): DocumentEntry | undefined {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id];
}

export function canSelectAll(state: AppState): boolean {
  const doc = entryOf(state)?.doc;
  return !!doc && doc.width > 0 && doc.height > 0;
}

export function canDeselect(state: AppState): boolean {
  const entry = entryOf(state);
  return quickMaskOf(entry) ? currentSelection(entry) !== null : !!entry?.doc.selection;
}

export function canReselect(state: AppState): boolean {
  return rememberedSelection(entryOf(state)) !== null;
}

export function canInvertSelection(state: AppState): boolean {
  const entry = entryOf(state);
  return quickMaskOf(entry) !== null || currentSelection(entry) !== null;
}

export function canModifySelection(state: AppState): boolean {
  return currentSelection(entryOf(state)) !== null;
}

// ------------------------------------------------------------------ Quick Mask

/** Buffer id under which the view's renderer holds the Quick Mask buffer (never in `bufferStore`). */
export const QUICK_MASK_BUFFER_ID: BufferId = 'quick-mask';

/** History step labels of the Quick Mask mode switches. */
export const ENTER_QUICK_MASK_LABEL = 'Edit in Quick Mask';
export const EXIT_QUICK_MASK_LABEL = 'Quick Mask';

/** True while the active document is in Quick Mask. */
export function isQuickMask(store: AppStore = getAppStore()): boolean {
  return quickMaskOf(entryOf(store.getState())) !== null;
}

/** Menu check state of Select > Edit in Quick Mask Mode. */
export function isQuickMaskState(state: AppState): boolean {
  return quickMaskOf(entryOf(state)) !== null;
}

export function canToggleQuickMask(state: AppState): boolean {
  return canSelectAll(state);
}

/**
 * The active document's Quick Mask buffer (document-sized coverage, 255 = selected), or null
 * outside Quick Mask. Replaced, never mutated, by every edit.
 */
export function quickMaskAlpha(store: AppStore = getAppStore()): Uint8Array | null {
  return quickMaskOf(entryOf(store.getState()));
}

/** The Quick Mask buffer as the view's renderer takes it, or null outside Quick Mask. */
export function quickMaskBuffer(
  store: AppStore = getAppStore(),
): { id: BufferId; pixels: Uint8Array } | null {
  const pixels = quickMaskAlpha(store);
  return pixels ? { id: QUICK_MASK_BUFFER_ID, pixels } : null;
}

/**
 * Enters Quick Mask on the active document as one step: the selection's coverage (or, without a
 * selection, an all-zero buffer: everything masked) becomes the Quick Mask buffer. Returns false
 * without a document or when Quick Mask is already on.
 */
export function enterQuickMask(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const { doc, history } = active[1];
  if (doc.width === 0 || doc.height === 0 || quickMaskOf(active[1])) return false;
  const selection = activeSelection(doc);
  const alpha = selection ? selection.alpha : new Uint8Array(doc.width * doc.height);
  return commit(
    {
      label: ENTER_QUICK_MASK_LABEL,
      // A selection's array is already retained by the step that made it.
      bytes: selection ? 0 : alpha.byteLength,
      marksDirty: false,
      apply: (d) => {
        quickMasks.set(history, alpha);
        return d;
      },
      revert: (d) => {
        quickMasks.delete(history);
        return d;
      },
    },
    store,
  );
}

/**
 * Leaves Quick Mask on the active document as one `Quick Mask` step: the buffer becomes the
 * selection (an all-zero buffer = no selection). Returns false outside Quick Mask.
 */
export function exitQuickMask(store: AppStore = getAppStore()): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const { doc, history } = active[1];
  const alpha = quickMaskOf(active[1]);
  if (!alpha) return false;
  const before = doc.selection ?? null;
  const next = selectionFromAlpha(doc.width, doc.height, alpha);
  const after = isEmpty(next) ? null : next;
  return commit(
    {
      label: EXIT_QUICK_MASK_LABEL,
      bytes: 0,
      marksDirty: false,
      apply: (d) => {
        quickMasks.delete(history);
        return { ...d, selection: after };
      },
      revert: (d) => {
        quickMasks.set(history, alpha);
        return { ...d, selection: before };
      },
    },
    store,
  );
}

/** Q: enters or leaves Quick Mask on the active document. */
export function toggleQuickMask(store: AppStore = getAppStore()): boolean {
  return isQuickMask(store) ? exitQuickMask(store) : enterQuickMask(store);
}

function copyRect(source: Uint8Array, width: number, rect: Rect): Uint8Array {
  const out = new Uint8Array(rect.width * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const from = (rect.y + y) * width + rect.x;
    out.set(source.subarray(from, from + rect.width), y * rect.width);
  }
  return out;
}

function pasteRect(target: Uint8Array, width: number, rect: Rect, pixels: Uint8Array): Uint8Array {
  const out = target.slice();
  for (let y = 0; y < rect.height; y++) {
    out.set(pixels.subarray(y * rect.width, (y + 1) * rect.width), (rect.y + y) * width + rect.x);
  }
  return out;
}

/**
 * Records a Brush/Eraser stroke on the active document's Quick Mask buffer as one step labelled
 * `label`: `rect` (buffer px) of `after` replaces the buffer. Only the rect is retained. Returns
 * false (recording nothing) outside Quick Mask, when `before` is no longer the buffer (it was
 * replaced meanwhile) or when the sizes do not fit.
 */
export function commitQuickMaskStroke(
  label: string,
  rect: Rect,
  before: Uint8Array,
  after: Uint8Array,
  store: AppStore = getAppStore(),
): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const { doc, history } = active[1];
  const width = doc.width;
  if (quickMaskOf(active[1]) !== before || after.length !== before.length) return false;
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.x + rect.width > width ||
    rect.y + rect.height > doc.height
  ) {
    return false;
  }
  const beforeRect = copyRect(before, width, rect);
  const afterRect = copyRect(after, width, rect);
  const paste = (pixels: Uint8Array) => (d: Document) => {
    const current = quickMasks.get(history);
    if (current && current.length === width * d.height) {
      quickMasks.set(history, pasteRect(current, width, rect, pixels));
    }
    return d;
  };
  return commit(
    {
      label,
      bytes: beforeRect.byteLength + afterRect.byteLength,
      // Quick Mask is part of the selection, which is never saved.
      marksDirty: false,
      apply: paste(afterRect),
      revert: paste(beforeRect),
    },
    store,
  );
}
