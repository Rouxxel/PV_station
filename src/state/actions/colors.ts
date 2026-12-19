// Foreground and background colours (PRD §2.5): set, swap (X) and reset to black/white (D).
// The X and D shortcuts are declared here and added to the shortcut table as their own source.

import { registerShortcutSource, type ShortcutBinding } from '../../app/shortcuts';
import { getAppStore, type AppStore, type Colors } from '../store';

export const DEFAULT_COLORS: Readonly<Colors> = Object.freeze({ fg: '#000000', bg: '#ffffff' });

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

/** Lower-case `#rrggbb`; throws on anything else (no shorthand, no alpha). */
function normalizeHex(colour: string): string {
  if (!HEX_COLOUR.test(colour)) throw new Error(`Invalid colour "${colour}" (expected #rrggbb)`);
  return colour.toLowerCase();
}

function setColors(next: Colors, store: AppStore): void {
  const { colors } = store.getState();
  if (colors.fg === next.fg && colors.bg === next.bg) return;
  store.setState({ colors: next });
}

export function setForeground(colour: string, store: AppStore = getAppStore()): void {
  setColors({ ...store.getState().colors, fg: normalizeHex(colour) }, store);
}

export function setBackground(colour: string, store: AppStore = getAppStore()): void {
  setColors({ ...store.getState().colors, bg: normalizeHex(colour) }, store);
}

/** Exchanges the foreground and background colours (X). */
export function swapColors(store: AppStore = getAppStore()): void {
  const { fg, bg } = store.getState().colors;
  setColors({ fg: bg, bg: fg }, store);
}

/** Foreground black, background white (D). */
export function resetColors(store: AppStore = getAppStore()): void {
  setColors({ ...DEFAULT_COLORS }, store);
}

/** Shortcut bindings of the colour actions; live wherever tool letters are. */
export function colorShortcuts(): ShortcutBinding[] {
  return [
    { id: 'colors.swap', keys: 'X', context: 'canvas', run: () => swapColors() },
    { id: 'colors.reset', keys: 'D', context: 'canvas', run: () => resetColors() },
  ];
}

const unregister = registerShortcutSource(colorShortcuts);

// A hot-reloaded copy of this module registers again: drop the old source first.
if (import.meta.hot) import.meta.hot.dispose(unregister);
