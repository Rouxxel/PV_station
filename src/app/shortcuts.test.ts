import { describe, expect, it, vi } from 'vitest';
import { buildMenus, collectMenuEntries, isMenuItem, type MenuEntry } from './menu/menuModel';
import {
  collectShortcuts,
  eventToKeys,
  findConflicts,
  formatKeys,
  handleShortcutEvent,
  menuShortcuts,
  normalizeKeys,
  registerShortcutSource,
  type ShortcutBinding,
} from './shortcuts';

function keyEvent(init: Partial<KeyboardEvent> & { key: string; code?: string }): KeyboardEvent {
  let prevented = false;
  return {
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    isComposing: false,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
    ...init,
  } as KeyboardEvent;
}

describe('the real shortcut table', () => {
  it('has no conflicts', () => {
    expect(findConflicts(collectShortcuts())).toEqual([]);
  });

  it('binds undo and both redo chords', () => {
    const table = collectShortcuts().map((b) => `${b.id}=${b.keys}`);
    expect(table).toEqual(
      expect.arrayContaining(['edit.undo=Ctrl+Z', 'edit.redo=Ctrl+Shift+Z', 'edit.redo=Ctrl+Y']),
    );
  });
});

describe('findConflicts', () => {
  const run = () => {};

  it('reports a crafted duplicate in one context', () => {
    const list: ShortcutBinding[] = [
      ...collectShortcuts(),
      { id: 'crafted.duplicate', keys: 'ctrl+z', context: 'global', run },
    ];
    expect(findConflicts(list)).toEqual([
      { keys: 'Ctrl+Z', contexts: ['global'], ids: ['edit.undo', 'crafted.duplicate'] },
    ]);
  });

  it('treats global and canvas as live together, dialog and text-input as separate', () => {
    expect(
      findConflicts([
        { id: 'a', keys: 'B', context: 'global' },
        { id: 'b', keys: 'B', context: 'canvas' },
      ]),
    ).toHaveLength(1);
    expect(
      findConflicts([
        { id: 'a', keys: 'Ctrl+Z', context: 'global' },
        { id: 'b', keys: 'Ctrl+Z', context: 'dialog' },
        { id: 'c', keys: 'Ctrl+Z', context: 'text-input' },
      ]),
    ).toEqual([]);
  });

  it('ignores one owner repeating its own key', () => {
    expect(
      findConflicts([
        { id: 'a', keys: 'Ctrl+Y', context: 'global' },
        { id: 'a', keys: 'Ctrl+Y', context: 'global' },
      ]),
    ).toEqual([]);
  });
});

describe('registerShortcutSource', () => {
  it('adds bindings until unregistered', () => {
    const remove = registerShortcutSource(() => [
      { id: 'test.fake-source', keys: 'b', context: 'canvas', run: () => {} },
    ]);
    expect(collectShortcuts().some((b) => b.id === 'test.fake-source' && b.keys === 'B')).toBe(
      true,
    );
    remove();
    expect(collectShortcuts().some((b) => b.id === 'test.fake-source')).toBe(false);
  });
});

describe('key strings', () => {
  it('normalises modifier order, aliases and case', () => {
    expect(normalizeKeys('shift+ctrl+z')).toBe('Ctrl+Shift+Z');
    expect(normalizeKeys('Cmd+Alt+s')).toBe('Ctrl+Alt+S');
    expect(normalizeKeys('Ctrl++')).toBe('Ctrl++');
    expect(() => normalizeKeys('Ctrl+Shift')).toThrow();
    expect(() => normalizeKeys('Ctrl+A+B')).toThrow();
  });

  it('maps Ctrl to Meta on macOS only', () => {
    const ctrlZ = keyEvent({ key: 'z', code: 'KeyZ', ctrlKey: true });
    const metaZ = keyEvent({ key: 'z', code: 'KeyZ', metaKey: true });
    expect(eventToKeys(ctrlZ, false)).toBe('Ctrl+Z');
    expect(eventToKeys(metaZ, false)).toBeNull();
    expect(eventToKeys(metaZ, true)).toBe('Ctrl+Z');
    expect(eventToKeys(ctrlZ, true)).toBeNull();
    expect(eventToKeys(keyEvent({ key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true }))).toBe(
      'Ctrl+Shift+Z',
    );
    expect(eventToKeys(keyEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true }))).toBe(
      null,
    );
    expect(formatKeys('Ctrl+Shift+Z', true)).toBe('Cmd+Shift+Z');
    expect(formatKeys('Ctrl+Shift+Z', false)).toBe('Ctrl+Shift+Z');
  });
});

describe('handleShortcutEvent', () => {
  function binding(overrides: Partial<ShortcutBinding> = {}): ShortcutBinding {
    return { id: 'x', keys: 'Ctrl+Z', context: 'global', run: vi.fn(), ...overrides };
  }

  it('runs the owning binding and prevents the browser default', () => {
    const b = binding();
    const event = keyEvent({ key: 'z', code: 'KeyZ', ctrlKey: true });
    const handled = handleShortcutEvent(event, {
      isMac: false,
      isDialogOpen: () => false,
      collect: () => [b],
    });
    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(b.run).toHaveBeenCalledOnce();
  });

  it('claims but does not run a disabled binding', () => {
    const b = binding({ enabled: () => false });
    const event = keyEvent({ key: 'z', code: 'KeyZ', ctrlKey: true });
    handleShortcutEvent(event, { isMac: false, isDialogOpen: () => false, collect: () => [b] });
    expect(event.defaultPrevented).toBe(true);
    expect(b.run).not.toHaveBeenCalled();
  });

  it('keeps global shortcuts away from open dialogs', () => {
    const b = binding();
    const event = keyEvent({ key: 'z', code: 'KeyZ', ctrlKey: true });
    const handled = handleShortcutEvent(event, {
      isMac: false,
      isDialogOpen: () => true,
      collect: () => [b],
    });
    expect(handled).toBe(false);
    expect(b.run).not.toHaveBeenCalled();
  });
});

describe('menu model', () => {
  it('shows every menu in order and sorts items by order', () => {
    const menus = buildMenus();
    expect(menus.map((m) => m.name)).toEqual([
      'File',
      'Edit',
      'Image',
      'Layer',
      'Select',
      'Filter',
      'AI',
      'View',
      'Window',
    ]);
    const edit = menus.find((m) => m.name === 'Edit')!;
    expect(edit.nodes.map((n) => (n.type === 'item' ? n.item.label : n.type))).toEqual([
      'Undo',
      'Redo',
      'separator',
      'Fill…',
      'Stroke…',
      'separator',
      'Free Transform',
      'submenu',
    ]);
    const view = menus.find((m) => m.name === 'View')!;
    expect(view.nodes[0]).toMatchObject({ type: 'submenu', label: 'Theme' });
  });

  it('registers Sharpen and Grain with dynamic eligibility and keeps later-phase items disabled', () => {
    const items = collectMenuEntries().filter(isMenuItem);
    const placeholders = items.filter((item) => item.menu === 'AI' || item.id === 'filter.blur');
    expect(placeholders.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        'filter.blur',
        'ai.remove-background',
        'ai.upscale',
        'ai.generative-fill',
        'ai.relight',
      ]),
    );
    for (const item of placeholders) expect(item.disabledReason).toBe('COMING IN A LATER PHASE');

    const filterItems = items.filter((item) => item.menu === 'Filter' && item.id !== 'filter.blur');
    expect(filterItems.map((item) => item.id)).toEqual(['filter.sharpen', 'filter.grain']);
    for (const item of filterItems) {
      expect(item.disabledReason).toBeUndefined();
      expect(item.enabled).toBeTypeOf('function');
    }
  });

  it('rejects duplicate item ids and groups submenus', () => {
    const entry: MenuEntry = { id: 'dup', menu: 'File', order: 1, label: 'A', run: () => {} };
    expect(() => collectMenuEntries({ a: { items: [entry] }, b: { items: [entry] } })).toThrow(
      /Duplicate/,
    );
    const menus = buildMenus([
      { id: 's2', menu: 'File', submenu: 'Sub', order: 5, label: 'S2', run: () => {} },
      { id: 'top', menu: 'File', order: 3, label: 'Top', run: () => {} },
      { type: 'separator', id: 'sep', menu: 'File', order: 4 },
      { id: 's1', menu: 'File', submenu: 'Sub', order: 6, label: 'S1', run: () => {} },
    ]);
    const file = menus[0]!;
    expect(file.nodes.map((n) => n.type)).toEqual(['item', 'separator', 'submenu']);
    const sub = file.nodes[2];
    expect(sub?.type === 'submenu' && sub.children.length).toBe(2);
  });

  it('menu shortcuts claim disabled items without running them', () => {
    const run = vi.fn();
    const [b] = menuShortcuts([
      {
        id: 'later',
        menu: 'Filter',
        order: 1,
        label: 'L',
        disabledReason: 'COMING IN A LATER PHASE',
        shortcut: { keys: 'Ctrl+Alt+B', context: 'global' },
        run,
      },
    ]);
    expect(b?.enabled?.()).toBe(false);
  });
});
