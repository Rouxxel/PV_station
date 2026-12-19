import { describe, expect, it } from 'vitest';
import { createDocument } from '../document/ops';
import type { Document } from '../document/types';
import {
  DEFAULT_HISTORY_BUDGET_BYTES,
  HistoryBudget,
  HistoryStack,
  MIN_ACTIVE_UNDO_STEPS,
  type Command,
} from './history';

/** Command that appends `/<label>` to the document name; revert strips it again. */
function rename(label: string, bytes = 1): Command {
  const suffix = `/${label}`;
  return {
    label,
    bytes,
    apply: (doc) => ({ ...doc, name: doc.name + suffix }),
    revert: (doc) => {
      if (!doc.name.endsWith(suffix)) throw new Error(`revert ${label} on "${doc.name}"`);
      return { ...doc, name: doc.name.slice(0, -suffix.length) };
    },
  };
}

function newDoc(id = 'doc'): Document {
  return createDocument({ id, name: 'base', width: 4, height: 4 });
}

/** Applies and pushes each command, returning the resulting document. */
function run(stack: HistoryStack, doc: Document, commands: Command[]): Document {
  let current = doc;
  for (const command of commands) {
    current = command.apply(current);
    stack.push(command);
  }
  return current;
}

function steps(prefix: string, count: number, bytes = 1): Command[] {
  return Array.from({ length: count }, (_, i) => rename(`${prefix}${i}`, bytes));
}

/** Undoes everything that is left and returns the resulting document. */
function undoAll(stack: HistoryStack, doc: Document): Document {
  let current = doc;
  while (stack.canUndo) current = stack.undo(current);
  return current;
}

describe('HistoryStack', () => {
  it('undoes newest first and redoes in the original order', () => {
    const stack = new HistoryStack();
    let doc = run(stack, newDoc(), [rename('a'), rename('b'), rename('c')]);
    expect(doc.name).toBe('base/a/b/c');

    doc = stack.undo(doc);
    expect(doc.name).toBe('base/a/b');
    doc = stack.undo(doc);
    expect(doc.name).toBe('base/a');
    expect(stack.undoLabel).toBe('a');
    expect(stack.redoLabel).toBe('b');
    expect(stack.redoLabels()).toEqual(['b', 'c']);

    doc = stack.redo(doc);
    expect(doc.name).toBe('base/a/b');
    doc = stack.redo(doc);
    expect(doc.name).toBe('base/a/b/c');
    expect(stack.canRedo).toBe(false);
    expect(stack.undoLabels()).toEqual(['a', 'b', 'c']);
  });

  it('returns the document unchanged when there is nothing to undo or redo', () => {
    const stack = new HistoryStack();
    const doc = newDoc();
    expect(stack.canUndo).toBe(false);
    expect(stack.canRedo).toBe(false);
    expect(stack.undo(doc)).toBe(doc);
    expect(stack.redo(doc)).toBe(doc);
    expect(stack.undoLabel).toBeNull();
    expect(stack.redoLabel).toBeNull();
  });

  it('peeks the commands undo and redo would run', () => {
    const stack = new HistoryStack();
    expect(stack.peekUndo()).toBeNull();
    expect(stack.peekRedo()).toBeNull();
    const a = rename('a');
    const b = rename('b');
    let doc = run(stack, newDoc(), [a, b]);
    expect(stack.peekUndo()).toBe(b);
    doc = stack.undo(doc);
    expect(stack.peekUndo()).toBe(a);
    expect(stack.peekRedo()).toBe(b);
    stack.redo(doc);
    expect(stack.peekRedo()).toBeNull();
  });

  it('drops the redo branch when pushing after an undo', () => {
    const stack = new HistoryStack();
    let doc = run(stack, newDoc(), [rename('a'), rename('b'), rename('c')]);
    doc = stack.undo(stack.undo(doc));
    doc = run(stack, doc, [rename('x')]);

    expect(doc.name).toBe('base/a/x');
    expect(stack.canRedo).toBe(false);
    expect(stack.size).toBe(2);
    expect(stack.undoLabels()).toEqual(['a', 'x']);
    expect(undoAll(stack, doc).name).toBe('base');
  });

  it('accounts bytes for undo and redo entries and frees dropped redo entries', () => {
    const stack = new HistoryStack();
    let doc = run(stack, newDoc(), [rename('a', 10), rename('b', 20), rename('c', 30)]);
    expect(stack.bytes).toBe(60);

    doc = stack.undo(doc);
    expect(stack.bytes).toBe(60);
    expect(stack.size).toBe(3);

    run(stack, doc, [rename('d', 5)]);
    expect(stack.bytes).toBe(35);

    stack.clear();
    expect(stack.bytes).toBe(0);
    expect(stack.size).toBe(0);
  });

  it('rejects negative or non-finite bytes', () => {
    const stack = new HistoryStack();
    expect(() => stack.push(rename('a', -1))).toThrow(RangeError);
    expect(() => stack.push(rename('a', Number.NaN))).toThrow(RangeError);
    expect(stack.size).toBe(0);
  });
});

describe('HistoryBudget', () => {
  it('defaults to 1.5 GB and keeps 50 active steps', () => {
    expect(DEFAULT_HISTORY_BUDGET_BYTES).toBe(1.5 * 1024 ** 3);
    expect(MIN_ACTIVE_UNDO_STEPS).toBe(50);
    expect(new HistoryBudget().limitBytes).toBe(DEFAULT_HISTORY_BUDGET_BYTES);
  });

  it('rejects an invalid limit', () => {
    expect(() => new HistoryBudget({ limitBytes: -1 })).toThrow(RangeError);
    expect(() => new HistoryBudget().setLimit(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => new HistoryBudget({ minActiveSteps: 1.5 })).toThrow(RangeError);
  });

  it('evicts nothing while under the limit', () => {
    const budget = new HistoryBudget({ limitBytes: 100 });
    const stack = new HistoryStack();
    budget.register('a', stack);
    budget.setActive('a');
    run(stack, newDoc('a'), steps('a', 10, 10));
    expect(budget.totalBytes).toBe(100);
    expect(budget.remaining('a')).toBe(10);
  });

  it('evicts the inactive document first, oldest step first, across two documents', () => {
    const budget = new HistoryBudget({ limitBytes: 10, minActiveSteps: 2 });
    const a = new HistoryStack();
    const b = new HistoryStack();
    budget.register('a', a);
    budget.register('b', b);

    budget.setActive('a');
    const docA = run(a, newDoc('a'), steps('a', 4));
    budget.setActive('b');
    let docB = run(b, newDoc('b'), steps('b', 6));
    expect(budget.totalBytes).toBe(10);

    // Over budget: a (inactive) loses its oldest steps before b loses anything.
    docB = run(b, docB, steps('b-more', 3));
    expect(a.undoLabels()).toEqual(['a3']);
    expect(b.undoCount).toBe(9);
    expect(budget.totalBytes).toBe(10);

    // Once a is exhausted, b's steps beyond the protected newest 2 go, oldest first.
    docB = run(b, docB, steps('b-last', 2));
    expect(a.undoCount).toBe(0);
    expect(b.undoLabels()[0]).toBe('b1');
    expect(budget.remaining('a')).toBe(0);
    expect(budget.remaining('b')).toBe(10);

    // Remaining history still undoes correctly back to the oldest retained state.
    expect(undoAll(a, docA)).toBe(docA); // fully evicted: nothing left to undo
    expect(undoAll(b, docB).name).toBe('base/b0');
  });

  it('evicts older active steps beyond the guarantee before newer inactive steps', () => {
    const budget = new HistoryBudget({ limitBytes: 6, minActiveSteps: 2 });
    const a = new HistoryStack();
    const b = new HistoryStack();
    budget.register('a', a);
    budget.register('b', b);
    budget.setActive('a');
    const docA = run(a, newDoc('a'), steps('a-old', 3));
    run(b, newDoc('b'), steps('b', 3));
    run(a, docA, steps('a-new', 1));

    expect(a.undoLabels()).toEqual(['a-old1', 'a-old2', 'a-new0']);
    expect(b.undoCount).toBe(3);
  });

  it('keeps the 50 newest active steps when the budget allows', () => {
    const budget = new HistoryBudget({ limitBytes: 60 });
    const active = new HistoryStack();
    const inactive = new HistoryStack();
    budget.register('active', active);
    budget.register('inactive', inactive);
    budget.setActive('active');
    run(inactive, newDoc('inactive'), steps('i', 20));
    run(active, newDoc('active'), steps('a', 70));

    expect(budget.totalBytes).toBe(60);
    expect(budget.remaining('active')).toBeGreaterThanOrEqual(50);
    expect(active.undoLabels().at(-1)).toBe('a69');
    expect(active.undoLabels().slice(-50)).toEqual(
      Array.from({ length: 50 }, (_, i) => `a${i + 20}`),
    );
  });

  it('evicts protected active steps when inactive documents are exhausted', () => {
    const budget = new HistoryBudget({ limitBytes: 30 });
    const active = new HistoryStack();
    const inactive = new HistoryStack();
    budget.register('active', active);
    budget.register('inactive', inactive);
    budget.setActive('active');
    run(inactive, newDoc('inactive'), steps('i', 5));
    const doc = run(active, newDoc('active'), steps('a', 40));

    expect(budget.remaining('inactive')).toBe(0);
    expect(budget.remaining('active')).toBe(30);
    expect(active.undoLabels()[0]).toBe('a10');
    expect(undoAll(active, doc).name).toBe(
      `base/${Array.from({ length: 10 }, (_, i) => `a${i}`).join('/')}`,
    );
  });

  it('drops inactive redo entries first and active redo before active undo', () => {
    const budget = new HistoryBudget({ limitBytes: 8, minActiveSteps: 0 });
    const a = new HistoryStack();
    const b = new HistoryStack();
    budget.register('a', a);
    budget.register('b', b);

    a.undo(run(a, newDoc('a'), steps('a', 3)));
    let docB = run(b, newDoc('b'), steps('b', 3));
    docB = b.undo(b.undo(docB));
    budget.setActive('b');
    expect(budget.totalBytes).toBe(6);

    // 3 over: inactive a's redo goes first, then the oldest undo (a0, older than b0).
    docB = b.redo(docB);
    budget.setLimit(4);
    expect(a.canRedo).toBe(false);
    expect(a.undoLabels()).toEqual(['a1']);
    expect(b.size).toBe(3);

    // Only b left to shrink: its redo goes before any of its undo steps.
    budget.unregister('a');
    budget.setLimit(2);
    expect(b.canRedo).toBe(false);
    expect(b.undoLabels()).toEqual(['b0', 'b1']);
    expect(b.undo(b.undo(docB)).name).toBe('base');
  });

  it('can evict a single command larger than the limit, leaving the history empty', () => {
    const budget = new HistoryBudget({ limitBytes: 10 });
    const stack = new HistoryStack();
    budget.register('a', stack);
    budget.setActive('a');
    run(stack, newDoc('a'), [rename('small', 5), rename('huge', 50)]);
    expect(stack.size).toBe(0);
    expect(budget.totalBytes).toBe(0);
  });

  it('reports remaining undo steps per document and 0 for unknown ids', () => {
    const budget = new HistoryBudget();
    const stack = new HistoryStack();
    budget.register('a', stack);
    const doc = run(stack, newDoc('a'), steps('a', 3));
    stack.undo(doc);
    expect(budget.remaining('a')).toBe(2);
    expect(budget.remaining('missing')).toBe(0);
  });

  it('stops enforcing on a stack after it is unregistered', () => {
    const budget = new HistoryBudget({ limitBytes: 2 });
    const stack = new HistoryStack();
    budget.register('a', stack);
    budget.setActive('a');
    budget.unregister('a');
    run(stack, newDoc('a'), steps('a', 5));
    expect(stack.undoCount).toBe(5);
    expect(budget.activeId).toBeNull();
    expect(budget.getStack('a')).toBeUndefined();
  });
});
