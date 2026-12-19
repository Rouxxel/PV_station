import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { getAppStore, useAppStore, type AppState } from '../../state/store';
import { formatKeys } from '../shortcuts';
import { buildMenus, isItemEnabled, type MenuNode } from './menuModel';

const MENUS = buildMenus();

/** Positions of focusable rows (items and submenus) in a node list. */
function navigable(nodes: readonly MenuNode[]): number[] {
  return nodes.flatMap((node, index) => (node.type === 'separator' ? [] : [index]));
}

function stepIndex(nodes: readonly MenuNode[], from: number | undefined, delta: 1 | -1): number {
  const rows = navigable(nodes);
  if (rows.length === 0) return -1;
  const at = from === undefined ? -1 : rows.indexOf(from);
  if (at === -1) return (delta === 1 ? rows[0] : rows[rows.length - 1]) ?? -1;
  return rows[(at + delta + rows.length) % rows.length] ?? -1;
}

function edgeIndex(nodes: readonly MenuNode[], last: boolean): number {
  const rows = navigable(nodes);
  return (last ? rows[rows.length - 1] : rows[0]) ?? -1;
}

function nodesAt(menu: number, path: readonly number[]): readonly MenuNode[] {
  const top = MENUS[menu]?.nodes ?? [];
  if (path.length < 2) return top;
  const parent = top[path[0]!];
  return parent?.type === 'submenu' ? parent.children : [];
}

function rowId(menu: number, path: readonly number[]): string {
  return `menu-row-${menu}-${path.join('-')}`;
}

// ------------------------------------------------------------------ styles (tokens only)

const barStyle: CSSProperties = { overflow: 'visible', zIndex: 10, padding: 0 };

const topStyle = (inverted: boolean, hovered: boolean): CSSProperties => ({
  height: 'var(--h-strip)',
  padding: '0 var(--sp-2)',
  border: 0,
  borderRadius: 'var(--radius-0)',
  font: 'inherit',
  fontFamily: 'var(--font-ui)',
  fontSize: 'var(--type-body-size)',
  lineHeight: 'var(--type-body-lh)',
  cursor: 'default',
  color: inverted ? 'var(--surface-1)' : 'var(--text-1)',
  background: inverted ? 'var(--text-1)' : hovered ? 'var(--surface-raised-hover)' : 'transparent',
});

const dropStyle = (submenu: boolean): CSSProperties => ({
  position: 'absolute',
  top: submenu ? -1 : '100%',
  left: submenu ? '100%' : 0,
  width: 'max-content',
  minWidth: 240,
  padding: 0,
  background: 'var(--surface-1)',
  border: 'var(--line) solid var(--hairline-strong)',
  borderRadius: 'var(--radius-0)',
  boxShadow: '0 2px 0 var(--shadow-hard)',
  zIndex: 1,
});

const rowStyle = (highlighted: boolean, enabled: boolean): CSSProperties => ({
  position: 'relative',
  display: 'grid',
  gridTemplateColumns: '12px minmax(0, 1fr) auto',
  alignItems: 'center',
  columnGap: 'var(--sp-2)',
  height: 'var(--h-control)',
  padding: '0 var(--sp-2)',
  whiteSpace: 'nowrap',
  cursor: 'default',
  outline: 'none',
  fontFamily: 'var(--font-ui)',
  fontSize: 'var(--type-body-size)',
  lineHeight: 'var(--type-body-lh)',
  color: !enabled ? 'var(--text-3)' : highlighted ? 'var(--surface-1)' : 'var(--text-1)',
  background: highlighted && enabled ? 'var(--text-1)' : highlighted ? 'var(--surface-2)' : '',
  // A disabled row cannot invert (it would read as actionable); it gets a focus frame instead.
  boxShadow: highlighted && !enabled ? 'inset 0 0 0 1px var(--accent-signal)' : 'none',
});

const monoStyle = (color: string): CSSProperties => ({
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--type-value-size)',
  lineHeight: 'var(--type-value-lh)',
  color,
  textAlign: 'right',
});

const reasonStyle: CSSProperties = {
  marginLeft: 'var(--sp-2)',
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--type-micro-size)',
  lineHeight: 'var(--type-micro-lh)',
  fontWeight: 500,
  letterSpacing: 'var(--track-micro)',
  textTransform: 'uppercase',
};

const checkStyle: CSSProperties = {
  width: 6,
  height: 6,
  margin: '0 auto',
  background: 'var(--accent-signal)',
};

const separatorStyle: CSSProperties = {
  height: 'var(--line)',
  margin: 'var(--sp-1) 0',
  background: 'var(--hairline)',
};

// ------------------------------------------------------------------ dropdown

interface MenuListProps {
  menu: number;
  nodes: readonly MenuNode[];
  /** Path of this list's parent row: [] for the top dropdown, [i] for a submenu. */
  base: number[];
  label: string;
  path: number[];
  submenuOpen: boolean;
  onHover(path: number[]): void;
  onActivate(path: number[]): void;
}

function MenuList({
  menu,
  nodes,
  base,
  label,
  path,
  submenuOpen,
  onHover,
  onActivate,
}: MenuListProps) {
  const state: AppState = useAppStore((s) => s);
  const level = base.length;
  const highlighted = path.length > level ? path[level] : undefined;

  return (
    <div role="menu" aria-label={label} style={dropStyle(level > 0)}>
      {nodes.length === 0 && (
        <div role="menuitem" aria-disabled="true" style={rowStyle(false, false)}>
          <span />
          <span style={{ ...reasonStyle, marginLeft: 0 }}>No items yet</span>
          <span />
        </div>
      )}
      {nodes.map((node, index) => {
        const here = [...base, index];
        if (node.type === 'separator') {
          return <div key={node.id} role="separator" style={separatorStyle} />;
        }
        const isHighlighted = highlighted === index;
        if (node.type === 'submenu') {
          const open = isHighlighted && submenuOpen;
          return (
            <div
              key={node.id}
              id={rowId(menu, here)}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={open}
              tabIndex={-1}
              style={rowStyle(isHighlighted, true)}
              onPointerEnter={() => onHover(here)}
              onClick={() => onActivate(here)}
            >
              <span />
              <span>{node.label}</span>
              <span style={monoStyle('inherit')} aria-hidden="true">
                ▸
              </span>
              {open && (
                <MenuList
                  menu={menu}
                  nodes={node.children}
                  base={here}
                  label={node.label}
                  path={path}
                  submenuOpen={submenuOpen}
                  onHover={onHover}
                  onActivate={onActivate}
                />
              )}
            </div>
          );
        }
        const { item } = node;
        const enabled = isItemEnabled(item, state);
        const checked = item.checked?.(state);
        const keyColor = !enabled
          ? 'var(--text-3)'
          : isHighlighted
            ? 'var(--surface-1)'
            : 'var(--text-2)';
        return (
          <div
            key={item.id}
            id={rowId(menu, here)}
            data-item-id={item.id}
            role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={checked}
            aria-disabled={enabled ? undefined : 'true'}
            aria-keyshortcuts={item.shortcut ? formatKeys(item.shortcut.keys) : undefined}
            tabIndex={-1}
            style={rowStyle(isHighlighted, enabled)}
            onPointerEnter={() => onHover(here)}
            onClick={(event) => {
              event.stopPropagation();
              onActivate(here);
            }}
          >
            <span aria-hidden="true">
              {checked && <span style={{ ...checkStyle, display: 'block' }} />}
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {item.label}
              {item.disabledReason && <span style={reasonStyle}>{item.disabledReason}</span>}
            </span>
            <span style={monoStyle(keyColor)}>
              {item.shortcut ? formatKeys(item.shortcut.keys) : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ menu bar

/**
 * The application menu bar (WAI-ARIA menubar pattern). Alt or F10 focuses it; Left/Right move
 * between menus, Up/Down within one, Right/Left open and close submenus, Enter runs, Esc closes.
 */
export function MenuBar() {
  const barRef = useRef<HTMLElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<'top' | 'row' | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [path, setPath] = useState<number[]>([]);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const [hoverTop, setHoverTop] = useState<number | null>(null);

  // Apply the focus requested by the last interaction once the DOM reflects it.
  useEffect(() => {
    const want = pendingFocus.current;
    pendingFocus.current = null;
    const bar = barRef.current;
    if (!want || !bar) return;
    const target =
      want === 'row' && open !== null && path.length > 0
        ? bar.querySelector<HTMLElement>(`#${rowId(open, path)}`)
        : bar.querySelector<HTMLElement>(`[data-menu-index="${focusIndex}"]`);
    target?.focus();
  });

  const closeAll = (restore: boolean) => {
    setOpen(null);
    setPath([]);
    setSubmenuOpen(false);
    if (!restore) return;
    const back = restoreRef.current;
    restoreRef.current = null;
    if (back && back.isConnected) back.focus();
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };

  const openMenu = (index: number, highlight: 'first' | 'last' | 'none') => {
    const nodes = MENUS[index]?.nodes ?? [];
    const row = highlight === 'none' ? -1 : edgeIndex(nodes, highlight === 'last');
    setOpen(index);
    setFocusIndex(index);
    setSubmenuOpen(false);
    setPath(row >= 0 ? [row] : []);
    pendingFocus.current = row >= 0 ? 'row' : 'top';
  };

  const focusTop = (index: number) => {
    setFocusIndex(index);
    pendingFocus.current = 'top';
  };

  const activate = (target: number[]) => {
    if (open === null) return;
    const node = nodesAt(open, target)[target[target.length - 1]!];
    if (!node || node.type === 'separator') return;
    if (node.type === 'submenu') {
      const first = edgeIndex(node.children, false);
      setPath(first >= 0 ? [...target, first] : target);
      setSubmenuOpen(true);
      pendingFocus.current = 'row';
      return;
    }
    if (!isItemEnabled(node.item, getAppStore().getState())) return;
    closeAll(true);
    node.item.run();
  };

  // Alt (pressed and released alone) and F10 toggle keyboard focus on the bar.
  useEffect(() => {
    let altAlone = false;
    const toggle = () => {
      if (barRef.current?.contains(document.activeElement)) {
        closeAll(true);
      } else {
        const active = document.activeElement;
        restoreRef.current =
          active instanceof HTMLElement && active !== document.body ? active : null;
        focusTop(0);
        setOpen(null);
        // Focus synchronously too: the effect only runs after a re-render.
        barRef.current?.querySelector<HTMLElement>('[data-menu-index="0"]')?.focus();
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      altAlone = event.key === 'Alt' && !event.ctrlKey && !event.shiftKey && !event.metaKey;
      if (
        event.key === 'F10' &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        toggle();
      }
    };
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Alt' && altAlone) {
        event.preventDefault();
        toggle();
      }
      altAlone = false;
    };
    const cancelAlt = () => {
      altAlone = false;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', cancelAlt);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerdown', cancelAlt);
    };
  });

  // A pointer press anywhere outside the bar closes an open menu.
  useEffect(() => {
    if (open === null) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      setOpen(null);
      setPath([]);
      setSubmenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const count = MENUS.length;
    const prev = (focusIndex - 1 + count) % count;
    const next = (focusIndex + 1) % count;
    const inRows = open !== null && path.length > 0;
    const key = event.key;
    let handled = true;

    if (!inRows) {
      // Focus is on a top-level menu title.
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const to = key === 'ArrowLeft' ? prev : next;
        if (open !== null) openMenu(to, 'none');
        else focusTop(to);
      } else if (key === 'Home' || key === 'End') {
        focusTop(key === 'Home' ? 0 : count - 1);
        if (open !== null) openMenu(key === 'Home' ? 0 : count - 1, 'none');
      } else if (key === 'ArrowDown' || key === 'Enter' || key === ' ') {
        openMenu(focusIndex, 'first');
      } else if (key === 'ArrowUp') {
        openMenu(focusIndex, 'last');
      } else if (key === 'Escape') {
        if (open !== null) {
          setOpen(null);
          setPath([]);
        } else {
          closeAll(true);
        }
      } else if (key === 'Tab') {
        closeAll(false);
        handled = false;
      } else {
        handled = false;
      }
    } else {
      const level = path.length - 1;
      const nodes = nodesAt(open, path);
      const current = path[level];
      const setRow = (row: number) => {
        if (row < 0) return;
        setPath([...path.slice(0, level), row]);
        setSubmenuOpen(level > 0);
        pendingFocus.current = 'row';
      };
      const node = current === undefined ? undefined : nodes[current];
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        setRow(stepIndex(nodes, current, key === 'ArrowDown' ? 1 : -1));
      } else if (key === 'Home' || key === 'End') {
        setRow(edgeIndex(nodes, key === 'End'));
      } else if (key === 'ArrowRight') {
        if (node?.type === 'submenu') activate(path);
        else openMenu(next, 'first');
      } else if (key === 'ArrowLeft') {
        if (level > 0) {
          setPath(path.slice(0, level));
          setSubmenuOpen(false);
          pendingFocus.current = 'row';
        } else {
          openMenu(prev, 'first');
        }
      } else if (key === 'Enter' || key === ' ') {
        activate(path);
      } else if (key === 'Escape') {
        if (level > 0) {
          setPath(path.slice(0, level));
          setSubmenuOpen(false);
          pendingFocus.current = 'row';
        } else {
          setOpen(null);
          setPath([]);
          focusTop(focusIndex);
        }
      } else if (key === 'Tab') {
        closeAll(false);
        handled = false;
      } else {
        handled = false;
      }
    }

    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onHoverRow = (target: number[]) => {
    const nodes = open === null ? [] : nodesAt(open, target);
    const node = nodes[target[target.length - 1]!];
    setPath(target);
    // Hovering a submenu title opens it; hovering a row inside keeps it open.
    setSubmenuOpen(target.length > 1 || node?.type === 'submenu');
    pendingFocus.current = 'row';
  };

  return (
    <section
      ref={barRef}
      className="slot grain"
      data-slot="menu"
      aria-label="Menu bar"
      style={barStyle}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (!(from instanceof HTMLElement) || !barRef.current?.contains(from)) {
          if (from instanceof HTMLElement) restoreRef.current = from;
        }
      }}
      onBlur={(event) => {
        const to = event.relatedTarget;
        if (open !== null && to instanceof Node && !barRef.current?.contains(to)) {
          setOpen(null);
          setPath([]);
          setSubmenuOpen(false);
        }
      }}
    >
      <div
        role="menubar"
        aria-label="Main menu"
        aria-orientation="horizontal"
        style={{ display: 'flex' }}
      >
        {MENUS.map((menu, index) => (
          <div key={menu.name} style={{ position: 'relative' }}>
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={open === index}
              data-menu-index={index}
              tabIndex={index === focusIndex ? 0 : -1}
              style={topStyle(open === index, hoverTop === index)}
              onPointerEnter={() => {
                setHoverTop(index);
                if (open !== null && open !== index) openMenu(index, 'none');
              }}
              onPointerLeave={() => setHoverTop(null)}
              onClick={() => {
                if (open === index) {
                  setOpen(null);
                  setPath([]);
                } else {
                  openMenu(index, 'none');
                }
              }}
            >
              {menu.name}
            </button>
            {open === index && (
              <MenuList
                menu={index}
                nodes={menu.nodes}
                base={[]}
                label={menu.name}
                path={path}
                submenuOpen={submenuOpen}
                onHover={onHoverRow}
                onActivate={activate}
              />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
