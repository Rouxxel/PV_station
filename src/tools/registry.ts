// Tool registry. Every `./<tool>.ts` module exports `tool: Tool`; this aggregator collects them
// with `import.meta.glob`, so adding a tool adds a file and never edits this one. Tool shortcuts
// are collected into the single shortcut table by `app/shortcuts.ts` via `toolShortcuts`.

import type { ShortcutBinding } from '../app/shortcuts';
import { commit } from '../state/actions/history';
import { getAppStore, type AppStore } from '../state/store';
import { PAINT_TOOL_IDS } from './brush';
import type {
  Tool,
  ToolActivationContext,
  ToolModule,
  ToolOption,
  ToolOptionValue,
  ToolOptionValues,
} from './types';

export interface ToolRegistry {
  /** Every tool, in module path order. */
  readonly tools: readonly Tool[];
  get(id: string): Tool | undefined;
  /** Makes `id` the active tool, calling the old tool's `onDeactivate` and the new `onActivate`. */
  activate(id: string, store?: AppStore): void;
  /** The tool's options: schema defaults overridden by valid values in `toolOptions[id]`. */
  options(id: string, store?: AppStore): ToolOptionValues;
  /** Stores one option value (numbers are clamped and snapped). Throws on an invalid value. */
  setOption(id: string, key: string, value: ToolOptionValue, store?: AppStore): void;
  /** Shortcut bindings of every tool, for the shortcut table. */
  shortcuts(): ShortcutBinding[];
}

export interface BuildRegistryOptions {
  /** Store used when a call passes none; defaults to the app store. */
  getStore?: () => AppStore;
}

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

function isValidValue(option: ToolOption, value: unknown): boolean {
  switch (option.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'select':
      return typeof value === 'string' && option.choices.some((c) => c.value === value);
    case 'toggle':
      return typeof value === 'boolean';
    case 'colour':
      return typeof value === 'string' && HEX_COLOUR.test(value);
  }
}

function clampNumber(option: ToolOption, value: number): number {
  if (option.type !== 'number') return value;
  const snapped = option.step > 0 ? Math.round(value / option.step) * option.step : value;
  // Remove float noise from the snap (0.1 * 3 = 0.30000000000000004).
  const tidy = Number(snapped.toFixed(10));
  return Math.min(option.max, Math.max(option.min, tidy));
}

function validateTool(tool: Tool, path: string): void {
  if (typeof tool.id !== 'string' || tool.id === '') {
    throw new Error(`Tool in ${path} has no id`);
  }
  if (tool.shortcut && tool.shortcut.context !== 'canvas') {
    throw new Error(`Tool "${tool.id}" shortcut must use the 'canvas' context`);
  }
  const keys = new Set<string>();
  for (const option of tool.optionsSchema) {
    if (keys.has(option.key)) {
      throw new Error(`Tool "${tool.id}" declares option "${option.key}" twice`);
    }
    keys.add(option.key);
    if (!isValidValue(option, option.default)) {
      throw new Error(`Tool "${tool.id}" option "${option.key}" has an invalid default`);
    }
  }
}

function storedOptions(store: AppStore, id: string): Record<string, unknown> {
  const stored = store.getState().toolOptions[id];
  return typeof stored === 'object' && stored !== null && !Array.isArray(stored)
    ? (stored as Record<string, unknown>)
    : {};
}

/**
 * Builds a registry from tool modules keyed by path (the shape `import.meta.glob` returns).
 * Throws when a module exports no `tool`, on duplicate ids and on invalid tool declarations.
 */
export function buildRegistry(
  modules: Record<string, Partial<ToolModule>>,
  { getStore = getAppStore }: BuildRegistryOptions = {},
): ToolRegistry {
  const byId = new Map<string, Tool>();
  for (const path of Object.keys(modules).sort()) {
    const tool = modules[path]?.tool;
    if (!tool) throw new Error(`Tool module ${path} does not export "tool"`);
    validateTool(tool, path);
    if (byId.has(tool.id)) throw new Error(`Duplicate tool id "${tool.id}" (in ${path})`);
    byId.set(tool.id, tool);
  }
  const tools = Object.freeze([...byId.values()]);
  /** Group name -> the group's most recently active tool id. */
  const groupCurrent = new Map<string, string>();

  function options(id: string, store: AppStore = getStore()): ToolOptionValues {
    const tool = byId.get(id);
    if (!tool) throw new Error(`Unknown tool "${id}"`);
    const stored = storedOptions(store, id);
    const result: Record<string, ToolOptionValue> = {};
    for (const option of tool.optionsSchema) {
      const value = stored[option.key];
      result[option.key] = isValidValue(option, value)
        ? (value as ToolOptionValue)
        : option.default;
    }
    return result;
  }

  function activationContext(tool: Tool, store: AppStore): ToolActivationContext {
    const state = store.getState();
    const entry = state.activeDocumentId === null ? null : state.documents[state.activeDocumentId];
    return {
      doc: entry?.doc ?? null,
      colors: state.colors,
      options: options(tool.id, store),
      actions: { store, commit: (command) => commit(command, store) },
    };
  }

  function activate(id: string, store: AppStore = getStore()): void {
    const next = byId.get(id);
    if (!next) throw new Error(`Unknown tool "${id}"`);
    const previousId = store.getState().activeToolId;
    if (previousId === id) return;
    const previous = byId.get(previousId);
    if (previous?.onDeactivate) previous.onDeactivate(activationContext(previous, store));
    store.setState({ activeToolId: id });
    if (next.group !== undefined) groupCurrent.set(next.group, id);
    next.onActivate?.(activationContext(next, store));
  }

  function setOption(
    id: string,
    key: string,
    value: ToolOptionValue,
    store: AppStore = getStore(),
  ): void {
    const tool = byId.get(id);
    if (!tool) throw new Error(`Unknown tool "${id}"`);
    const option = tool.optionsSchema.find((o) => o.key === key);
    if (!option) throw new Error(`Tool "${id}" has no option "${key}"`);
    if (!isValidValue(option, value)) {
      throw new Error(`Invalid value ${JSON.stringify(value)} for "${id}.${key}"`);
    }
    const stored = typeof value === 'number' ? clampNumber(option, value) : value;
    const { toolOptions } = store.getState();
    // Both paint tools subscribe to their own options record. Update the shared shape together.
    const ids = key === 'shape' && PAINT_TOOL_IDS.includes(id) ? PAINT_TOOL_IDS : [id];
    const nextOptions = { ...toolOptions };
    for (const toolId of ids) {
      nextOptions[toolId] = { ...storedOptions(store, toolId), [key]: stored };
    }
    store.setState({ toolOptions: nextOptions });
  }

  /** The tool a letter selects within `candidates` (tools of one slot sharing the letter). */
  function pick(candidates: readonly Tool[], cycle: boolean): Tool {
    const store = getStore();
    const activeIndex = candidates.findIndex((t) => t.id === store.getState().activeToolId);
    if (activeIndex >= 0) {
      return cycle ? candidates[(activeIndex + 1) % candidates.length]! : candidates[activeIndex]!;
    }
    const group = candidates[0]!.group;
    const remembered = group === undefined ? undefined : groupCurrent.get(group);
    return candidates.find((t) => t.id === remembered) ?? candidates[0]!;
  }

  function shortcuts(): ShortcutBinding[] {
    // Slot = group name or the lone tool; each (slot, key) pair becomes one binding.
    const slots = new Map<string, { owner: string; keys: string; tools: Tool[] }>();
    for (const tool of tools) {
      if (!tool.shortcut) continue;
      const owner = tool.group === undefined ? `tool.${tool.id}` : `tool-group.${tool.group}`;
      for (const keys of [tool.shortcut.keys, ...(tool.shortcut.alternateKeys ?? [])]) {
        const slotKey = `${owner}|${keys.toUpperCase()}`;
        const slot = slots.get(slotKey) ?? { owner, keys, tools: [] };
        slot.tools.push(tool);
        slots.set(slotKey, slot);
      }
    }
    const bindings: ShortcutBinding[] = [];
    for (const { owner, keys, tools: candidates } of slots.values()) {
      bindings.push({
        id: owner,
        keys,
        context: 'canvas',
        run: () => activate(pick(candidates, false).id),
      });
      if (candidates.length > 1) {
        bindings.push({
          id: owner,
          keys: `Shift+${keys}`,
          context: 'canvas',
          run: () => activate(pick(candidates, true).id),
        });
      }
    }
    return bindings;
  }

  return { tools, get: (id) => byId.get(id), activate, options, setOption, shortcuts };
}

const toolModules = import.meta.glob<ToolModule>(
  ['./*.ts', '!./types.ts', '!./registry.ts', '!./input.ts', '!./*.test.ts'],
  { eager: true },
);

const registry = buildRegistry(toolModules);

export function getTools(): readonly Tool[] {
  return registry.tools;
}

export function getTool(id: string): Tool | undefined {
  return registry.get(id);
}

export function activateTool(id: string, store?: AppStore): void {
  registry.activate(id, store);
}

export function getToolOptions(id: string, store?: AppStore): ToolOptionValues {
  return registry.options(id, store);
}

export function setToolOption(
  id: string,
  key: string,
  value: ToolOptionValue,
  store?: AppStore,
): void {
  registry.setOption(id, key, value, store);
}

/** Shortcut source for the app's tools; registered by `app/shortcuts.ts`. */
export function toolShortcuts(): ShortcutBinding[] {
  return registry.shortcuts();
}
