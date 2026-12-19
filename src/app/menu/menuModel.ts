// Menu bar data model. Every `./items/*.ts` module exports `items: MenuEntry[]`; this aggregator
// collects them with `import.meta.glob`, so adding menu items adds files and never edits this one.

import type { AppState } from '../../state/store';
import type { Shortcut } from '../shortcuts';

/** The top-level menus, in bar order. Every one is shown, even without items. */
export const MENU_NAMES = [
  'File',
  'Edit',
  'Image',
  'Layer',
  'Select',
  'Filter',
  'AI',
  'View',
  'Window',
] as const;

export type MenuName = (typeof MENU_NAMES)[number];

export interface MenuItem {
  type?: 'item';
  /** Unique across all menus, e.g. `'edit.undo'`. Also the shortcut owner id. */
  id: string;
  menu: MenuName;
  /** Sort key within the menu (or submenu); lower comes first. */
  order: number;
  label: string;
  /** Groups the item under a submenu of this label, e.g. `View > Theme`. */
  submenu?: string;
  shortcut?: Shortcut;
  /** Defaults to enabled. Ignored when `disabledReason` is set. */
  enabled?(state: AppState): boolean;
  /** When present the item is a check item (`menuitemcheckbox`). */
  checked?(state: AppState): boolean;
  run(): void;
  /** Permanently disables the item; shown as an uppercase suffix, e.g. `COMING IN A LATER PHASE`. */
  disabledReason?: string;
}

export interface MenuSeparator {
  type: 'separator';
  id: string;
  menu: MenuName;
  order: number;
  submenu?: string;
}

export type MenuEntry = MenuItem | MenuSeparator;

export interface MenuItemModule {
  items: readonly MenuEntry[];
}

export type MenuNode =
  | { type: 'item'; item: MenuItem }
  | { type: 'separator'; id: string }
  | { type: 'submenu'; id: string; label: string; children: MenuNode[] };

export interface Menu {
  name: MenuName;
  nodes: MenuNode[];
}

export function isMenuItem(entry: MenuEntry): entry is MenuItem {
  return entry.type !== 'separator';
}

/** Whether an item can run in this state. */
export function isItemEnabled(item: MenuItem, state: AppState): boolean {
  if (item.disabledReason !== undefined) return false;
  return item.enabled?.(state) ?? true;
}

const itemModules = import.meta.glob<MenuItemModule>('./items/*.ts', { eager: true });

/** All entries from all item modules. Throws on a duplicate id. */
export function collectMenuEntries(
  modules: Record<string, MenuItemModule> = itemModules,
): MenuEntry[] {
  const entries = Object.keys(modules)
    .sort()
    .flatMap((path) => modules[path]?.items ?? []);
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error(`Duplicate menu item id "${entry.id}"`);
    ids.add(entry.id);
  }
  return entries;
}

function byOrder(a: { order: number; id: string }, b: { order: number; id: string }): number {
  return a.order - b.order || a.id.localeCompare(b.id);
}

function toNode(entry: MenuEntry): MenuNode {
  return isMenuItem(entry) ? { type: 'item', item: entry } : { type: 'separator', id: entry.id };
}

/**
 * The menu bar: every menu in `MENU_NAMES` order, entries sorted by `order`. Items sharing a
 * `submenu` label become one submenu node placed at the lowest order among its children.
 */
export function buildMenus(entries: readonly MenuEntry[] = collectMenuEntries()): Menu[] {
  return MENU_NAMES.map((name) => {
    const own = entries.filter((entry) => entry.menu === name);
    const top: { order: number; id: string; node: MenuNode }[] = [];
    const submenus = new Map<string, MenuEntry[]>();
    for (const entry of own) {
      if (entry.submenu === undefined) {
        top.push({ order: entry.order, id: entry.id, node: toNode(entry) });
      } else {
        const list = submenus.get(entry.submenu) ?? [];
        list.push(entry);
        submenus.set(entry.submenu, list);
      }
    }
    for (const [label, children] of submenus) {
      const sorted = [...children].sort(byOrder);
      const id = `${name}:${label}`;
      top.push({
        order: sorted[0]?.order ?? 0,
        id,
        node: { type: 'submenu', id, label, children: sorted.map(toNode) },
      });
    }
    return { name, nodes: top.sort(byOrder).map((entry) => entry.node) };
  });
}
