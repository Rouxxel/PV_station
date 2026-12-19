// THE shortcut table. Shortcuts are declared on the menu item (or tool) that owns them; this
// module collects them, normalises their key strings, detects conflicts and dispatches keydown
// events to the owner. Features add sources; they never edit the logic here.

import { getAppStore } from '../state/store';
import { toolShortcuts } from '../tools/registry';
import { collectMenuEntries, isMenuItem, type MenuEntry } from './menu/menuModel';

/**
 * Where a shortcut is live:
 * - `global` and `canvas`: whenever focus is not in a text input and no dialog is open (both are
 *   live at the same time, so they may not share keys);
 * - `dialog`: only while a dialog is open;
 * - `text-input`: only while a text field has focus.
 */
export type ShortcutContext = 'global' | 'canvas' | 'dialog' | 'text-input';

export interface Shortcut {
  /** Display and match string, modifiers first: `'Ctrl+Shift+Z'`. `Ctrl` is Cmd on macOS. */
  keys: string;
  context: ShortcutContext;
  /** Extra key strings that trigger the same action (not shown in menus), e.g. `'Ctrl+Y'`. */
  alternateKeys?: readonly string[];
}

/** One key combination bound to one action; an owner with alternate keys yields several. */
export interface ShortcutBinding {
  /** Id of the owning menu item or tool. */
  id: string;
  /** Normalised key string (see `normalizeKeys`). */
  keys: string;
  context: ShortcutContext;
  run(): void;
  /** When false the key is still claimed (no browser default) but nothing runs. */
  enabled?(): boolean;
}

export type ShortcutSource = () => readonly ShortcutBinding[];

export interface ShortcutConflict {
  keys: string;
  contexts: ShortcutContext[];
  ids: string[];
}

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift'] as const;
type Modifier = (typeof MODIFIER_ORDER)[number];
const MODIFIER_ALIASES: Record<string, Modifier> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  cmd: 'Ctrl',
  meta: 'Ctrl',
  mod: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};

function normalizeKeyName(key: string): string {
  if (key.length === 1) return key.toUpperCase();
  const lower = key.toLowerCase();
  if (lower === 'esc') return 'Escape';
  if (lower === 'del') return 'Delete';
  if (lower === 'space') return 'Space';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * Canonical form of a key string: modifiers in `Ctrl+Alt+Shift` order, single characters upper
 * case. Throws on an empty key or a string made only of modifiers.
 */
export function normalizeKeys(keys: string): string {
  // A trailing "+" is the plus key itself ("Ctrl++").
  const parts = keys.endsWith('++') ? [...keys.slice(0, -2).split('+'), '+'] : keys.split('+');
  const modifiers = new Set<Modifier>();
  let key: string | null = null;
  for (const raw of parts) {
    const part = raw.trim();
    if (part === '') throw new Error(`Invalid shortcut "${keys}"`);
    const modifier = MODIFIER_ALIASES[part.toLowerCase()];
    if (modifier) {
      modifiers.add(modifier);
    } else if (key === null) {
      key = normalizeKeyName(part);
    } else {
      throw new Error(`Shortcut "${keys}" names more than one key`);
    }
  }
  if (key === null) throw new Error(`Shortcut "${keys}" has no key`);
  return [...MODIFIER_ORDER.filter((m) => modifiers.has(m)), key].join('+');
}

/** True on macOS, where the `Ctrl` of a shortcut means the Command key. */
export function isMacPlatform(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return /Mac|iPhone|iPad/.test(nav?.userAgent ?? '');
}

/** Key string for menu display: `Ctrl+Z` on Windows/Linux, `Cmd+Z` on macOS. */
export function formatKeys(keys: string, isMac = isMacPlatform()): string {
  const normalized = normalizeKeys(keys);
  return isMac ? normalized.replace(/^Ctrl(?=\+)/, 'Cmd').replace('Alt+', 'Option+') : normalized;
}

type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

const PURE_MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'OS']);

/** Normalised key string of a keydown event, or null for bare modifiers and unmapped chords. */
export function eventToKeys(event: KeyEventLike, isMac = isMacPlatform()): string | null {
  if (PURE_MODIFIER_KEYS.has(event.key)) return null;
  // The physical Control key on macOS (and the Windows key elsewhere) is never a shortcut chord.
  if (isMac ? event.ctrlKey : event.metaKey) return null;
  const ctrl = isMac ? event.metaKey : event.ctrlKey;
  // Letters and digits come from the physical key so Shift (or a layout) does not change them.
  let key: string;
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (event.key === ' ') key = 'Space';
  else key = normalizeKeyName(event.key);
  const modifiers = [ctrl && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift'];
  return [...modifiers.filter(Boolean), key].join('+');
}

/** Bindings for every menu item that declares a shortcut. */
export function menuShortcuts(entries: readonly MenuEntry[] = collectMenuEntries()) {
  const bindings: ShortcutBinding[] = [];
  for (const entry of entries) {
    if (!isMenuItem(entry) || !entry.shortcut) continue;
    const item = entry;
    const { keys, context, alternateKeys = [] } = entry.shortcut;
    const enabled = () =>
      item.disabledReason === undefined && (item.enabled?.(getAppStore().getState()) ?? true);
    for (const combo of [keys, ...alternateKeys]) {
      bindings.push({ id: item.id, keys: normalizeKeys(combo), context, run: item.run, enabled });
    }
  }
  return bindings;
}

// Menu items and tools are the built-in sources. Tool bindings activate their tool (set
// `activeToolId`); a tool group's Shift+letter cycles through the group.
const sources: ShortcutSource[] = [() => menuShortcuts(), () => toolShortcuts()];

/**
 * Adds a provider of shortcut bindings (e.g. the tool registry). Returns a function that
 * removes it again.
 */
export function registerShortcutSource(source: ShortcutSource): () => void {
  sources.push(source);
  return () => {
    const index = sources.indexOf(source);
    if (index >= 0) sources.splice(index, 1);
  };
}

/** Every binding from every registered source, with normalised keys. */
export function collectShortcuts(): ShortcutBinding[] {
  return sources.flatMap((source) =>
    source().map((binding) => ({ ...binding, keys: normalizeKeys(binding.keys) })),
  );
}

function contextsOverlap(a: ShortcutContext, b: ShortcutContext): boolean {
  if (a === b) return true;
  const live = (c: ShortcutContext) => c === 'global' || c === 'canvas';
  return live(a) && live(b);
}

/**
 * Groups of bindings owned by different ids that share keys in contexts live at the same time.
 * An owner repeating its own key (same id) is not a conflict.
 */
export function findConflicts(
  list: readonly Pick<ShortcutBinding, 'id' | 'keys' | 'context'>[],
): ShortcutConflict[] {
  const conflicts: ShortcutConflict[] = [];
  const seen = new Set<string>();
  const normalized = list.map((b) => ({ ...b, keys: normalizeKeys(b.keys) }));
  normalized.forEach((binding, i) => {
    const clashing = normalized.filter(
      (other, j) =>
        j > i &&
        other.keys === binding.keys &&
        other.id !== binding.id &&
        contextsOverlap(other.context, binding.context),
    );
    if (clashing.length === 0) return;
    const group = [binding, ...clashing];
    const signature = `${binding.keys}|${binding.context}`;
    if (seen.has(signature)) return;
    seen.add(signature);
    conflicts.push({
      keys: binding.keys,
      contexts: [...new Set(group.map((b) => b.context))],
      ids: [...new Set(group.map((b) => b.id))],
    });
  });
  return conflicts;
}

function isTextInput(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'radio', 'range', 'color', 'submit', 'reset', 'file'].includes(
      target.type,
    );
  }
  return false;
}

export interface ShortcutHandlerOptions {
  isMac?: boolean;
  /** Whether a modal dialog is open; defaults to the app store's `dialog` field. */
  isDialogOpen?: () => boolean;
  collect?: () => readonly ShortcutBinding[];
}

/** Contexts live for a keydown with this target. */
export function activeContexts(target: EventTarget | null, dialogOpen: boolean) {
  if (isTextInput(target)) return ['text-input'] as ShortcutContext[];
  if (dialogOpen) return ['dialog'] as ShortcutContext[];
  return ['global', 'canvas'] as ShortcutContext[];
}

/**
 * Dispatches one keydown to the binding that owns it. Returns true (and prevents the browser
 * default) when a binding claimed the key, even if its action is currently disabled.
 */
export function handleShortcutEvent(
  event: KeyboardEvent,
  options: ShortcutHandlerOptions = {},
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  const keys = eventToKeys(event, options.isMac ?? isMacPlatform());
  if (keys === null) return false;
  const dialogOpen = options.isDialogOpen?.() ?? getAppStore().getState().dialog !== null;
  const contexts = activeContexts(event.target, dialogOpen);
  const bindings = (options.collect ?? collectShortcuts)();
  const binding = bindings.find((b) => b.keys === keys && contexts.includes(b.context));
  if (!binding) return false;
  event.preventDefault();
  if (binding.enabled?.() ?? true) binding.run();
  return true;
}

/** Installs the app-wide keydown handler; returns a function that removes it. */
export function installShortcutHandler(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
  options: ShortcutHandlerOptions = {},
): () => void {
  const listener = (event: KeyboardEvent) => {
    handleShortcutEvent(event, options);
  };
  target.addEventListener('keydown', listener);
  return () => target.removeEventListener('keydown', listener);
}
