import type { Document } from '../document/types';

/**
 * One undoable document change. `apply` and `revert` are pure: they return a new document.
 * `bytes` is the memory the command retains (the compressed snapshot size for pixel commands),
 * supplied by the caller and used only for budget accounting.
 */
export interface Command {
  label: string;
  apply(doc: Document): Document;
  revert(doc: Document): Document;
  bytes: number;
  /**
   * Whether committing, undoing or redoing this command marks the document dirty (default
   * true). Set to false for changes that are never saved, such as the selection.
   */
  marksDirty?: boolean;
}

/** Default app-wide history budget: 1.5 GB of retained command bytes. */
export const DEFAULT_HISTORY_BUDGET_BYTES = 1.5 * 1024 ** 3;

/** Undo steps of the active document protected from eviction while any other step can go. */
export const MIN_ACTIVE_UNDO_STEPS = 50;

interface Entry {
  command: Command;
  /** Global push order across all stacks; lower = older. */
  seq: number;
}

let nextSeq = 0;

function validateCommand(command: Command): void {
  if (!Number.isFinite(command.bytes) || command.bytes < 0) {
    throw new RangeError(`Command bytes must be a finite number >= 0, got ${command.bytes}`);
  }
}

/**
 * Linear undo/redo stack for one document. Pushing after an undo discards the redo branch.
 * `bytes` counts every retained command, redo entries included.
 */
export class HistoryStack {
  /** Oldest first; the last entry is the next one to undo. */
  private readonly undoEntries: Entry[] = [];
  /** The last entry is the next one to redo (so index 0 is the farthest redo). */
  private readonly redoEntries: Entry[] = [];
  private retainedBytes = 0;
  private changeListener: (() => void) | null = null;

  get canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  get canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  get undoCount(): number {
    return this.undoEntries.length;
  }

  get redoCount(): number {
    return this.redoEntries.length;
  }

  /** Number of retained commands (undo + redo). */
  get size(): number {
    return this.undoEntries.length + this.redoEntries.length;
  }

  get bytes(): number {
    return this.retainedBytes;
  }

  /** Label of the step `undo` would revert, for "Undo <label>" menu text. */
  get undoLabel(): string | null {
    return this.undoEntries.at(-1)?.command.label ?? null;
  }

  /** Label of the step `redo` would re-apply. */
  get redoLabel(): string | null {
    return this.redoEntries.at(-1)?.command.label ?? null;
  }

  /** The command `undo` would revert, or null if there is none. */
  peekUndo(): Command | null {
    return this.undoEntries.at(-1)?.command ?? null;
  }

  /** The command `redo` would re-apply, or null if there is none. */
  peekRedo(): Command | null {
    return this.redoEntries.at(-1)?.command ?? null;
  }

  /** Undo labels, oldest first. */
  undoLabels(): string[] {
    return this.undoEntries.map((entry) => entry.command.label);
  }

  /** Redo labels, next-to-redo first. */
  redoLabels(): string[] {
    return this.redoEntries.map((entry) => entry.command.label).reverse();
  }

  /**
   * Records a command that has already been applied to the document. Drops the redo branch,
   * then lets an attached budget evict if the total is now over its limit.
   */
  push(command: Command): void {
    validateCommand(command);
    for (const entry of this.redoEntries) this.retainedBytes -= entry.command.bytes;
    this.redoEntries.length = 0;
    this.undoEntries.push({ command, seq: nextSeq++ });
    this.retainedBytes += command.bytes;
    this.changeListener?.();
  }

  /** Reverts the newest undo step and returns the resulting document (unchanged if none). */
  undo(doc: Document): Document {
    const entry = this.undoEntries.pop();
    if (!entry) return doc;
    this.redoEntries.push(entry);
    return entry.command.revert(doc);
  }

  /** Re-applies the next redo step and returns the resulting document (unchanged if none). */
  redo(doc: Document): Document {
    const entry = this.redoEntries.pop();
    if (!entry) return doc;
    this.undoEntries.push(entry);
    return entry.command.apply(doc);
  }

  clear(): void {
    this.undoEntries.length = 0;
    this.redoEntries.length = 0;
    this.retainedBytes = 0;
  }

  /** @internal Budget hook, called after every push. */
  setChangeListener(listener: (() => void) | null): void {
    this.changeListener = listener;
  }

  /** @internal Push order of the oldest undo step, or null if there is none. */
  oldestUndoSeq(): number | null {
    return this.undoEntries[0]?.seq ?? null;
  }

  /** @internal Drops the oldest undo step; the remaining steps still undo correctly. */
  evictOldestUndo(): void {
    const entry = this.undoEntries.shift();
    if (entry) this.retainedBytes -= entry.command.bytes;
  }

  /** @internal Drops the farthest redo step; the nearer redo steps still redo correctly. */
  evictFarthestRedo(): void {
    const entry = this.redoEntries.shift();
    if (entry) this.retainedBytes -= entry.command.bytes;
  }
}

export interface HistoryBudgetOptions {
  /** Maximum retained bytes across all registered stacks. */
  limitBytes?: number;
  /** Newest undo steps of the active document kept while anything else can be evicted. */
  minActiveSteps?: number;
}

/**
 * Shared memory budget across every open document's history. After any push (or a change of
 * limit or active document) it evicts until the total fits, in this order:
 *
 * 1. Redo entries of inactive documents (farthest first): they are unreachable until the user
 *    switches back and then undoes nothing new, so they are the cheapest to lose.
 * 2. Undo steps of inactive documents and undo steps of the active document beyond its
 *    `minActiveSteps` newest, globally oldest first (push order is unique across stacks).
 * 3. Redo entries of the active document (farthest first). Within one document redo entries
 *    always go before its undo entries.
 * 4. The active document's protected newest steps, oldest first. Only reached when everything
 *    else is gone; the budget is a hard limit, so a single command larger than the limit
 *    leaves the history empty.
 *
 * Only the oldest undo step or the farthest redo step of a stack is ever removed, so the
 * remaining history always undoes and redoes correctly.
 */
export class HistoryBudget {
  private readonly stacks = new Map<string, HistoryStack>();
  private activeDocId: string | null = null;
  private limit: number;
  private readonly minActiveSteps: number;

  constructor(options: HistoryBudgetOptions = {}) {
    const { limitBytes = DEFAULT_HISTORY_BUDGET_BYTES, minActiveSteps = MIN_ACTIVE_UNDO_STEPS } =
      options;
    this.limit = HistoryBudget.validateLimit(limitBytes);
    if (!Number.isInteger(minActiveSteps) || minActiveSteps < 0) {
      throw new RangeError(`minActiveSteps must be an integer >= 0, got ${minActiveSteps}`);
    }
    this.minActiveSteps = minActiveSteps;
  }

  private static validateLimit(limitBytes: number): number {
    if (!Number.isFinite(limitBytes) || limitBytes < 0) {
      throw new RangeError(`History budget must be a finite number >= 0, got ${limitBytes}`);
    }
    return limitBytes;
  }

  get limitBytes(): number {
    return this.limit;
  }

  get activeId(): string | null {
    return this.activeDocId;
  }

  /** Total retained bytes across all registered stacks. */
  get totalBytes(): number {
    let total = 0;
    for (const stack of this.stacks.values()) total += stack.bytes;
    return total;
  }

  setLimit(limitBytes: number): void {
    this.limit = HistoryBudget.validateLimit(limitBytes);
    this.enforce();
  }

  /** Registers a document's stack (replacing any previous one for that id) and enforces. */
  register(docId: string, stack: HistoryStack): void {
    this.stacks.get(docId)?.setChangeListener(null);
    this.stacks.set(docId, stack);
    stack.setChangeListener(() => this.enforce());
    this.enforce();
  }

  /** Forgets a closed document's stack. */
  unregister(docId: string): void {
    const stack = this.stacks.get(docId);
    if (!stack) return;
    stack.setChangeListener(null);
    this.stacks.delete(docId);
    if (this.activeDocId === docId) this.activeDocId = null;
  }

  getStack(docId: string): HistoryStack | undefined {
    return this.stacks.get(docId);
  }

  setActive(docId: string | null): void {
    this.activeDocId = docId;
    this.enforce();
  }

  /** Undoable steps left for the document (status bar history count); 0 if unknown. */
  remaining(docId: string): number {
    return this.stacks.get(docId)?.undoCount ?? 0;
  }

  /** Evicts per the class-level policy until the total fits the limit. */
  enforce(): void {
    let total = this.totalBytes;
    while (total > this.limit) {
      const freed = this.evictOne();
      if (freed === null) return;
      total -= freed;
    }
  }

  /** Evicts one entry; returns the bytes freed, or null if every stack is empty. */
  private evictOne(): number | null {
    const active = this.activeDocId === null ? undefined : this.stacks.get(this.activeDocId);

    for (const stack of this.stacks.values()) {
      if (stack !== active && stack.canRedo) return HistoryBudget.measure(stack, 'redo');
    }

    let oldest: HistoryStack | null = null;
    let oldestSeq = Infinity;
    for (const stack of this.stacks.values()) {
      if (stack === active && stack.undoCount <= this.minActiveSteps) continue;
      const seq = stack.oldestUndoSeq();
      if (seq === null) continue;
      if (seq < oldestSeq) {
        oldest = stack;
        oldestSeq = seq;
      }
    }
    if (oldest) return HistoryBudget.measure(oldest, oldest.canRedo ? 'redo' : 'undo');

    if (active?.canRedo) return HistoryBudget.measure(active, 'redo');
    if (active?.canUndo) return HistoryBudget.measure(active, 'undo');
    return null;
  }

  private static measure(stack: HistoryStack, kind: 'undo' | 'redo'): number {
    const before = stack.bytes;
    if (kind === 'undo') stack.evictOldestUndo();
    else stack.evictFarthestRedo();
    return before - stack.bytes;
  }
}
