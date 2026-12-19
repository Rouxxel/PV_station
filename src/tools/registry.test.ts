import { describe, expect, it, vi } from 'vitest';
import {
  collectShortcuts,
  findConflicts,
  handleShortcutEvent,
  registerShortcutSource,
} from '../app/shortcuts';
import { createAppStore } from '../state/store';
import { buildRegistry, getToolOptions, getTools } from './registry';
import type { Tool } from './types';

function tool(id: string, extra: Partial<Tool> = {}): Tool {
  return { id, label: id, cursor: 'crosshair', optionsSchema: [], ...extra };
}

const brush = tool('brush', {
  shortcut: { keys: 'B', context: 'canvas' },
  optionsSchema: [
    { type: 'number', key: 'size', label: 'Size', min: 1, max: 500, step: 1, default: 20 },
    {
      type: 'select',
      key: 'tip',
      label: 'Tip',
      choices: [
        { value: 'round', label: 'Round' },
        { value: 'square', label: 'Square' },
      ],
      default: 'round',
    },
    { type: 'toggle', key: 'airbrush', label: 'Airbrush', default: false },
    { type: 'colour', key: 'tint', label: 'Tint', default: '#ff0000' },
  ],
});
const marqueeRect = tool('marquee-rect', {
  group: 'marquee',
  shortcut: { keys: 'M', context: 'canvas' },
});
const marqueeEllipse = tool('marquee-ellipse', {
  group: 'marquee',
  shortcut: { keys: 'M', context: 'canvas' },
});

function fixtures() {
  return {
    './brush.ts': { tool: brush },
    './marqueeEllipse.ts': { tool: marqueeEllipse },
    './marqueeRect.ts': { tool: marqueeRect },
  };
}

function setup() {
  const store = createAppStore({ storage: null });
  const registry = buildRegistry(fixtures(), { getStore: () => store });
  return { store, registry };
}

describe('the real registry', () => {
  it('loads only tool modules (framework files and tests are excluded)', () => {
    expect(getTools().every((t) => typeof t.id === 'string')).toBe(true);
    expect(getTools().map((t) => t.id)).not.toContain(undefined);
  });

  it('rejects unknown tools', () => {
    expect(() => getToolOptions('no-such-tool', createAppStore({ storage: null }))).toThrow(
      'Unknown tool',
    );
  });
});

describe('buildRegistry', () => {
  it('picks up fixture tool modules in path order', () => {
    const { registry } = setup();
    expect(registry.tools.map((t) => t.id)).toEqual(['brush', 'marquee-ellipse', 'marquee-rect']);
    expect(registry.get('brush')).toBe(brush);
  });

  it('rejects duplicate ids', () => {
    expect(() =>
      buildRegistry({ './a.ts': { tool: tool('brush') }, './b.ts': { tool: tool('brush') } }),
    ).toThrow('Duplicate tool id "brush"');
  });

  it('rejects modules without a tool and non-canvas shortcuts', () => {
    expect(() => buildRegistry({ './x.ts': {} })).toThrow('does not export "tool"');
    expect(() =>
      buildRegistry({
        './x.ts': { tool: tool('x', { shortcut: { keys: 'X', context: 'global' } }) },
      }),
    ).toThrow("'canvas'");
  });
});

describe('tool shortcuts', () => {
  it('appear in the shortcut table', () => {
    const { registry } = setup();
    const remove = registerShortcutSource(registry.shortcuts);
    try {
      const table = collectShortcuts().map((b) => `${b.id}=${b.keys}@${b.context}`);
      expect(table).toEqual(
        expect.arrayContaining([
          'tool.brush=B@canvas',
          'tool-group.marquee=M@canvas',
          'tool-group.marquee=Shift+M@canvas',
        ]),
      );
      expect(findConflicts(collectShortcuts())).toEqual([]);
    } finally {
      remove();
    }
  });

  it('reports a crafted conflicting tool shortcut', () => {
    const registry = buildRegistry({
      ...fixtures(),
      './bucket.ts': { tool: tool('bucket', { shortcut: { keys: 'b', context: 'canvas' } }) },
    });
    const remove = registerShortcutSource(registry.shortcuts);
    try {
      expect(findConflicts(collectShortcuts())).toEqual([
        { keys: 'B', contexts: ['canvas'], ids: ['tool.brush', 'tool.bucket'] },
      ]);
    } finally {
      remove();
    }
  });

  it('activates a tool by its key and cycles a group with Shift', () => {
    const { store, registry } = setup();
    const press = (code: string, shiftKey = false) =>
      handleShortcutEvent(
        {
          key: code.slice(3).toLowerCase(),
          code,
          shiftKey,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          target: null,
          isComposing: false,
          defaultPrevented: false,
          preventDefault() {},
        } as unknown as KeyboardEvent,
        { isMac: false, isDialogOpen: () => false, collect: registry.shortcuts },
      );

    expect(press('KeyB')).toBe(true);
    expect(store.getState().activeToolId).toBe('brush');
    expect(press('KeyM')).toBe(true);
    expect(store.getState().activeToolId).toBe('marquee-ellipse');
    press('KeyM', true);
    expect(store.getState().activeToolId).toBe('marquee-rect');
    press('KeyM', true);
    expect(store.getState().activeToolId).toBe('marquee-ellipse');
    press('KeyM', true);
    press('KeyB');
    // The letter returns to the group's last used tool.
    press('KeyM');
    expect(store.getState().activeToolId).toBe('marquee-rect');
  });
});

describe('activate', () => {
  it('sets activeToolId and calls deactivate then activate', () => {
    const calls: string[] = [];
    const a = tool('a', {
      onActivate: (ctx) => calls.push(`a+ ${ctx.doc === null}`),
      onDeactivate: () => calls.push('a-'),
    });
    const b = tool('b', { onActivate: () => calls.push('b+') });
    const store = createAppStore({ storage: null });
    const registry = buildRegistry({ './a.ts': { tool: a }, './b.ts': { tool: b } });
    registry.activate('a', store);
    registry.activate('a', store);
    registry.activate('b', store);
    expect(calls).toEqual(['a+ true', 'a-', 'b+']);
    expect(store.getState().activeToolId).toBe('b');
    expect(() => registry.activate('zzz', store)).toThrow('Unknown tool');
  });

  it('passes the merged options to onActivate', () => {
    const onActivate = vi.fn();
    const { store, registry } = setup();
    const withHook = buildRegistry({ './brush.ts': { tool: { ...brush, onActivate } } });
    registry.setOption('brush', 'size', 42, store);
    withHook.activate('brush', store);
    expect(onActivate.mock.calls[0]?.[0].options).toMatchObject({ size: 42, tip: 'round' });
  });
});

describe('tool options', () => {
  it('merges defaults with stored values and ignores invalid stored values', () => {
    const { store, registry } = setup();
    expect(registry.options('brush')).toEqual({
      size: 20,
      tip: 'round',
      airbrush: false,
      tint: '#ff0000',
    });
    store.setState({ toolOptions: { brush: { size: 'huge', tip: 'square', other: 1 } } });
    expect(registry.options('brush')).toEqual({
      size: 20,
      tip: 'square',
      airbrush: false,
      tint: '#ff0000',
    });
  });

  it('stores options, clamping numbers and rejecting invalid values', () => {
    const { store, registry } = setup();
    registry.setOption('brush', 'size', 9000);
    registry.setOption('brush', 'airbrush', true);
    expect(registry.options('brush')).toMatchObject({ size: 500, airbrush: true });
    expect(store.getState().toolOptions['brush']).toEqual({ size: 500, airbrush: true });
    expect(() => registry.setOption('brush', 'tip', 'star')).toThrow('Invalid value');
    expect(() => registry.setOption('brush', 'tint', 'red')).toThrow('Invalid value');
    expect(() => registry.setOption('brush', 'nope', 1)).toThrow('no option');
  });
});
