// Selection commands on the active document (PRD §2.4): set (marquee/lasso/wand results), Select
// All, Deselect, Reselect, Inverse and Select > Modify (Expand, Contract, Smooth, Feather, Border).
//
// - The selection lives on `Document.selection` (document-sized 8-bit coverage, null = nothing
//   selected; an empty result is stored as null). Every change is ONE undoable command recorded
//   through `commit`, like Photoshop's history states.
// - Selection is not saved in `.pvs`, so a selection command does not mark the document dirty:
//   the dirty flag is restored right after the commit. (Undo/redo of a selection step still mark
//   it dirty: the shared undo path does not know which commands are selection-only.)
// - Reselect memory: Deselect remembers the selection it removed, per document. It is keyed by
//   the document's history stack in a WeakMap (not a store field), so it goes away with the
//   document.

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
import type { Document, Selection } from '../../core/document/types';
import type { Command, HistoryStack } from '../../core/history/history';
import { getAppStore, type AppState, type AppStore, type DocumentEntry } from '../store';
import { commit } from './history';

const reselectMemory = new WeakMap<HistoryStack, Selection>();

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

/** A command that swaps the document's selection between `before` and `after`. */
function selectionCommand(label: string, before: Selection | null, after: Selection | null) {
  const command: Command = {
    label,
    // Each selection array is retained by the command that introduced it.
    bytes: after?.alpha.byteLength ?? 0,
    apply: (doc) => ({ ...doc, selection: after }),
    revert: (doc) => ({ ...doc, selection: before }),
  };
  return command;
}

/**
 * Replaces the active document's selection with `next` (null or an empty selection = nothing
 * selected) as one undoable step labelled `label`. Returns false, recording nothing, when no
 * document is open, `next` does not have the document's size, or nothing would change.
 */
export function setSelection(
  next: Selection | null,
  label = 'Set Selection',
  store: AppStore = getAppStore(),
): boolean {
  const active = activeEntry(store);
  if (!active) return false;
  const [id, entry] = active;
  const after = next && !isEmpty(next) ? next : null;
  if (after && !fitsDocument(after, entry.doc)) return false;
  const before = entry.doc.selection ?? null;
  if (before === after || (before === null && after === null)) return false;
  if (!commit(selectionCommand(label, before, after), store)) return false;
  // Selection is UI-level document state (never saved): keep the dirty flag as it was.
  const { documents } = store.getState();
  const updated = documents[id];
  if (updated && updated.dirty !== entry.dirty) {
    store.setState({ documents: { ...documents, [id]: { ...updated, dirty: entry.dirty } } });
  }
  return true;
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
  return setSelection(combine(activeSelection(doc), feathered, mode), label, store);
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
  const current = entry.doc.selection ?? null;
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
  const current = activeSelection(active[1].doc);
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
  return !!entryOf(state)?.doc.selection;
}

export function canReselect(state: AppState): boolean {
  return rememberedSelection(entryOf(state)) !== null;
}

export function canInvertSelection(state: AppState): boolean {
  return activeSelection(entryOf(state)?.doc) !== null;
}

export function canModifySelection(state: AppState): boolean {
  return activeSelection(entryOf(state)?.doc) !== null;
}
