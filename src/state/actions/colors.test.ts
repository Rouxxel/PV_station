import { describe, expect, it } from 'vitest';
import { collectShortcuts, findConflicts } from '../../app/shortcuts';
import { createAppStore } from '../store';
import { colorShortcuts, resetColors, setBackground, setForeground, swapColors } from './colors';

const newStore = () => createAppStore({ storage: null });

describe('colour actions', () => {
  it('starts with black on white', () => {
    expect(newStore().getState().colors).toEqual({ fg: '#000000', bg: '#ffffff' });
  });

  it('sets the foreground and background as lower-case #rrggbb', () => {
    const store = newStore();
    setForeground('#FF5A1F', store);
    setBackground('#123456', store);
    expect(store.getState().colors).toEqual({ fg: '#ff5a1f', bg: '#123456' });
  });

  it('rejects anything but #rrggbb and leaves the colours unchanged', () => {
    const store = newStore();
    for (const bad of ['#fff', '#ff5a1f80', 'ff5a1f', 'red', '#gg0000']) {
      expect(() => setForeground(bad, store)).toThrow(/#rrggbb/);
      expect(() => setBackground(bad, store)).toThrow(/#rrggbb/);
    }
    expect(store.getState().colors).toEqual({ fg: '#000000', bg: '#ffffff' });
  });

  it('swaps and resets', () => {
    const store = newStore();
    setForeground('#ff0000', store);
    swapColors(store);
    expect(store.getState().colors).toEqual({ fg: '#ffffff', bg: '#ff0000' });
    swapColors(store);
    expect(store.getState().colors).toEqual({ fg: '#ff0000', bg: '#ffffff' });
    resetColors(store);
    expect(store.getState().colors).toEqual({ fg: '#000000', bg: '#ffffff' });
  });

  it('does not notify subscribers when nothing changes', () => {
    const store = newStore();
    let calls = 0;
    store.subscribe(() => calls++);
    resetColors(store);
    setForeground('#000000', store);
    expect(calls).toBe(0);
  });
});

describe('colour shortcuts', () => {
  it('binds X and D in the canvas context', () => {
    expect(colorShortcuts().map(({ id, keys, context }) => ({ id, keys, context }))).toEqual([
      { id: 'colors.swap', keys: 'X', context: 'canvas' },
      { id: 'colors.reset', keys: 'D', context: 'canvas' },
    ]);
  });

  it('is part of the shortcut table without conflicts', () => {
    const all = collectShortcuts();
    expect(all.filter((b) => b.id.startsWith('colors.')).map((b) => b.keys)).toEqual(['X', 'D']);
    expect(findConflicts(all)).toEqual([]);
  });
});
