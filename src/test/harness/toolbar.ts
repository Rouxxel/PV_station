// Toolbar/options bar harness for e2e/ui/toolbar.spec.ts. The shipped tools (Hand, Zoom) have no
// options yet, so the options bar is mounted here against a registry built from fixture tools
// with every option type, on its own store. Nothing here is part of the app's registry.

import '@fontsource-variable/jetbrains-mono';
import '../../app/theme.css';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { OptionsBar } from '../../app/toolbar/OptionsBar.tsx';
import { Toolbar } from '../../app/toolbar/Toolbar.tsx';
import { createAppStore, type AppStore } from '../../state/store';
import { buildRegistry, type ToolRegistry } from '../../tools/registry';
import type { Tool } from '../../tools/types';

const base = { cursor: 'crosshair', optionsSchema: [] } as const;

const FIXTURE_TOOLS: Record<string, Tool> = {
  './a-brush.ts': {
    ...base,
    id: 'brush',
    label: 'Brush',
    shortcut: { keys: 'B', context: 'canvas' },
    optionsSchema: [
      {
        key: 'size',
        label: 'Size',
        type: 'number',
        min: 1,
        max: 2500,
        step: 1,
        unit: 'px',
        default: 20,
      },
      {
        key: 'mode',
        label: 'Mode',
        type: 'select',
        choices: [
          { value: 'normal', label: 'Normal' },
          { value: 'multiply', label: 'Multiply' },
        ],
        default: 'normal',
      },
      { key: 'pressure', label: 'Pressure', type: 'toggle', default: false },
      { key: 'tint', label: 'Tint', type: 'colour', default: '#808080' },
    ],
  },
  './b-marquee-rect.ts': {
    ...base,
    id: 'marquee-rect',
    label: 'Rectangular Marquee',
    group: 'marquee',
    shortcut: { keys: 'M', context: 'canvas' },
    optionsSchema: [
      {
        key: 'feather',
        label: 'Feather',
        type: 'number',
        min: 0,
        max: 250,
        step: 1,
        unit: 'px',
        default: 0,
      },
    ],
  },
  './c-marquee-ellipse.ts': {
    ...base,
    id: 'marquee-ellipse',
    label: 'Elliptical Marquee',
    group: 'marquee',
    shortcut: { keys: 'M', context: 'canvas' },
  },
  './d-hand.ts': {
    ...base,
    id: 'hand',
    label: 'Hand',
    icon: 'hand',
    shortcut: { keys: 'H', context: 'canvas' },
  },
};

function fixtureModules() {
  return Object.fromEntries(Object.entries(FIXTURE_TOOLS).map(([path, tool]) => [path, { tool }]));
}

let mounted: { root: Root; store: AppStore; registry: ToolRegistry } | null = null;

/** Mounts the options bar and toolbar over the fixture registry (replacing any earlier mount). */
export function mount(theme: 'carbon' | 'lab' = 'carbon'): void {
  mounted?.root.unmount();
  document.documentElement.dataset['theme'] = theme;
  const store = createAppStore({ storage: null });
  const registry = buildRegistry(fixtureModules(), { getStore: () => store });
  registry.activate('brush', store);
  const container = document.getElementById('harness-root')!;
  container.textContent = '';
  // The workspace grid's own slot placement, cut down to the options bar and toolbar.
  container.className = 'workspace';
  Object.assign(container.style, {
    width: '681px',
    height: '353px',
    gridTemplateColumns: '40px 640px',
    gridTemplateRows: '32px 320px',
    gridTemplateAreas: "'options options' 'toolbar canvas'",
  });
  const root = createRoot(container);
  root.render([
    createElement(OptionsBar, { key: 'options', source: registry, store }),
    createElement(Toolbar, { key: 'toolbar', source: registry, store }),
  ]);
  mounted = { root, store, registry };
}

function current() {
  if (!mounted) throw new Error('Call mount() first');
  return mounted;
}

export function activate(id: string): void {
  const { registry, store } = current();
  registry.activate(id, store);
}

export function state(): { activeToolId: string; toolOptions: Record<string, unknown> } {
  const { activeToolId, toolOptions } = current().store.getState();
  return { activeToolId, toolOptions };
}
