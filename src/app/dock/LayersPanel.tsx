import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { AdjustmentType } from '../../core/adjustments/types';
import { removeLayer } from '../../core/document/tree';
import type { Document, GroupBlendMode, Layer, LayerId } from '../../core/document/types';
import {
  addLayer,
  cancelLayerPreview,
  deleteLayers,
  duplicateLayers,
  layerRows,
  normalizeLayerName,
  previewBlendMode,
  previewOpacity,
  rangeSelect,
  refuse,
  renameLayer,
  reorderLayer,
  selectLayer,
  selectionHasLocked,
  setBlendMode,
  setOpacity,
  stepActiveLayer,
  subscribeLayerNotices,
  toggleSelect,
  topSelectedLayers,
  type DropPosition,
  type LayerNotice,
  type LayerRowInfo,
} from '../../state/actions/layers';
import { ADJUSTMENT_LAYER_NAMES, addAdjustmentLayer } from '../../state/actions/adjustments';
import {
  groupLayerPair,
  groupLayers,
  layerPairDropTargets,
  ungroupLayers,
} from '../../state/actions/groups';
import { isMacPlatform } from '../shortcuts';
import { getAppStore, useAppStore, type AppState } from '../../state/store';
import { useTooltip } from '../toolbar/tooltip';
import { Fader } from '../ui/Fader';
import { DuplicateIcon, LayerRow, TrashIcon, type LayerRowAction } from './LayerRow';
import './LayersPanel.css';

function activeDocument(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? null : (state.documents[id]?.doc ?? null);
}

/** Zero-padded to at least two digits (`LAYERS // 08`). */
export function layerCountLabel(count: number): string {
  return String(count).padStart(2, '0');
}

function countLayers(layers: readonly Layer[]): number {
  let count = 0;
  for (const layer of layers) {
    count += 1;
    if (layer.kind === 'group') count += countLayers(layer.children);
  }
  return count;
}

/** Blend modes in list order; `null` marks a separator (Photoshop grouping). */
const BLEND_LIST: readonly (GroupBlendMode | null)[] = [
  'normal',
  null,
  'darken',
  'multiply',
  'color-burn',
  null,
  'lighten',
  'screen',
  'color-dodge',
  null,
  'overlay',
  'soft-light',
  'hard-light',
  null,
  'difference',
  'exclusion',
];

export const BLEND_LABELS: Record<GroupBlendMode, string> = {
  'pass-through': 'Pass Through',
  normal: 'Normal',
  multiply: 'Multiply',
  screen: 'Screen',
  overlay: 'Overlay',
  'soft-light': 'Soft Light',
  'hard-light': 'Hard Light',
  darken: 'Darken',
  lighten: 'Lighten',
  'color-dodge': 'Color Dodge',
  'color-burn': 'Color Burn',
  difference: 'Difference',
  exclusion: 'Exclusion',
};

/** How long a refusal notice stays in the footer readout. */
const NOTICE_MS = 1600;
/** Pointer travel (CSS px) before a row press turns into a drag. */
const DRAG_THRESHOLD = 4;
/** Distance from the list edge (CSS px) that scrolls the list while dragging. */
const AUTOSCROLL_EDGE = 16;

interface BlendSelectProps {
  value: GroupBlendMode;
  /** Pass Through is offered only when every target is a group. */
  groupsOnly: boolean;
  disabled: boolean;
}

/**
 * Recessed select for the blend mode (AESTHETICS §5.7). Hovering or arrowing through the open
 * list previews the mode on the canvas; a click or Enter commits it as one step, Escape or a
 * click outside restores the previous mode.
 */
function BlendSelect({ value, groupsOnly, disabled }: BlendSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState<GroupBlendMode | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const modes: readonly (GroupBlendMode | null)[] = groupsOnly
    ? ['pass-through', null, ...BLEND_LIST]
    : BLEND_LIST;
  const choices = modes.filter((mode): mode is GroupBlendMode => mode !== null);

  const close = (commitMode: GroupBlendMode | null) => {
    setOpen(false);
    setHighlight(null);
    if (commitMode === null) cancelLayerPreview();
    else setBlendMode(commitMode);
    buttonRef.current?.focus();
  };

  const show = () => {
    if (disabled) return;
    const rect = buttonRef.current!.getBoundingClientRect();
    setPosition({ left: Math.round(rect.left), top: Math.round(rect.bottom), width: rect.width });
    setHighlight(value);
    setOpen(true);
  };

  // Opens below the field, or above it when the list would run past the window bottom.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    list.focus();
    const button = buttonRef.current!.getBoundingClientRect();
    const height = list.getBoundingClientRect().height;
    if (button.bottom + height > window.innerHeight && button.top - height >= 0) {
      setPosition((current) => ({ ...current, top: Math.round(button.top - height) }));
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
      setHighlight(null);
      cancelLayerPreview();
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const hover = (mode: GroupBlendMode) => {
    setHighlight(mode);
    previewBlendMode(mode);
  };

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close(null);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      close(highlight);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = highlight === null ? -1 : choices.indexOf(highlight);
      const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
      const mode = choices[Math.max(0, Math.min(choices.length - 1, next))]!;
      hover(mode);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="layers-panel__select"
        aria-label="Blend mode"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close(null) : show())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className="layers-panel__select-value">{BLEND_LABELS[value]}</span>
        <span className="layers-panel__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open
        ? createPortal(
            <div
              ref={listRef}
              className="layers-panel__blend-list"
              role="listbox"
              aria-label="Blend modes"
              tabIndex={-1}
              aria-activedescendant={highlight === null ? undefined : `blend-option-${highlight}`}
              style={{ left: position.left, top: position.top, minWidth: position.width }}
              onKeyDown={onListKey}
              onPointerLeave={() => {
                // Leaving the list shows the committed mode again.
                setHighlight(null);
                cancelLayerPreview();
              }}
            >
              {modes.map((mode, index) =>
                mode === null ? (
                  <div key={`sep-${index}`} className="layers-panel__blend-sep" role="separator" />
                ) : (
                  <div
                    key={mode}
                    id={`blend-option-${mode}`}
                    role="option"
                    className="layers-panel__blend-option"
                    aria-selected={mode === value}
                    data-highlighted={mode === highlight ? '' : undefined}
                    onPointerEnter={() => hover(mode)}
                    onClick={() => close(mode)}
                  >
                    {BLEND_LABELS[mode]}
                  </div>
                ),
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** BLEND select and OPACITY fader for the active layer; changes apply to every selected layer. */
function LayerProperties({ doc }: { doc: Document }) {
  const targets = topSelectedLayers(doc);
  const activeLayer =
    targets.find((layer) => layer.id === doc.activeLayerId) ?? targets.at(-1) ?? null;
  const locked = selectionHasLocked(doc);
  const disabled = activeLayer === null || locked;
  const opacity = activeLayer === null ? 100 : Math.round(activeLayer.opacity * 100);
  return (
    <div className="layers-panel__props" data-locked={locked ? '' : undefined}>
      <div className="layers-panel__blend">
        <span className="layers-panel__label">BLEND</span>
        <BlendSelect
          value={activeLayer?.blendMode ?? 'normal'}
          groupsOnly={targets.length > 0 && targets.every((layer) => layer.kind === 'group')}
          disabled={disabled}
        />
      </div>
      <Fader
        className="layers-panel__opacity"
        label="OPACITY"
        value={opacity}
        min={0}
        max={100}
        defaultValue={100}
        unit="%"
        length={80}
        disabled={disabled}
        onChange={(value) => previewOpacity(value / 100)}
        onCommit={(value) => setOpacity(value / 100)}
      />
    </div>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.5v11M2.5 8h11" />
    </svg>
  );
}

/** Adjustment-layer footer glyph: a bisected circle in the panel's monoline icon style. */
function AdjustmentIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 2.5v11M8 5a3 3 0 0 1 0 6" />
    </svg>
  );
}

const ADJUSTMENT_TYPES: readonly AdjustmentType[] = ['hsl', 'curves', 'levels', 'exposure'];
const ADJUSTMENT_MENU_WIDTH = 132;

/**
 * Footer button opening the same four adjustment-layer choices as
 * Layer > New Adjustment Layer. The popup is a true menu: arrows move, Enter/Space chooses,
 * Escape closes, and a click outside dismisses it.
 */
function AdjustmentMenu() {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { trigger, tooltip } = useTooltip();

  const close = (focusButton = true) => {
    setOpen(false);
    if (focusButton) buttonRef.current?.focus();
  };

  const show = () => {
    const rect = buttonRef.current!.getBoundingClientRect();
    setPosition({
      left: Math.max(4, Math.round(rect.right - ADJUSTMENT_MENU_WIDTH)),
      top: Math.round(rect.top),
    });
    setOpen(true);
  };

  const choose = (type: AdjustmentType) => {
    addAdjustmentLayer(type);
    close();
  };

  useLayoutEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Tab') {
      close(false);
      return;
    }
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const items = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ];
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
    else if (event.key === 'ArrowUp') {
      next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    } else if (event.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next]?.focus();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="layers-panel__action"
        aria-label="New adjustment layer"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="new-adjustment-button"
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
        {...trigger('NEW ADJUSTMENT LAYER')}
      >
        <AdjustmentIcon />
      </button>
      {open
        ? createPortal(
            <div
              ref={listRef}
              className="layers-panel__adjustment-list"
              role="menu"
              aria-label="New adjustment layer"
              data-testid="new-adjustment-menu"
              style={{ left: position.left, top: position.top }}
              onKeyDown={onMenuKeyDown}
            >
              {ADJUSTMENT_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="layers-panel__adjustment-option"
                  onClick={() => choose(type)}
                >
                  {ADJUSTMENT_LAYER_NAMES[type]}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
      {tooltip}
    </>
  );
}

function wouldEmpty(doc: Document): boolean {
  const targets = topSelectedLayers(doc);
  if (targets.length === 0) return true;
  return targets.reduce((next, layer) => removeLayer(next, layer.id), doc).layers.length === 0;
}

interface DragRow extends LayerRowInfo {
  /** Offsets inside the scrollable list content. */
  top: number;
  bottom: number;
}

interface DragLayout {
  rows: DragRow[];
  top: number;
  bottom: number;
  scrollTop: number;
}

interface DragState {
  doc: Document;
  ids: ReadonlySet<LayerId>;
  blocked: ReadonlySet<LayerId>;
  groupTargets: ReadonlySet<LayerId>;
  target: { id: LayerId; position: DropPosition | 'group' } | null;
  lineTop: number | null;
}

interface PendingPress {
  pointerId: number;
  id: LayerId;
  x: number;
  y: number;
  clientY: number;
  layout: DragLayout;
  /** Plain press on a row of a multi-selection: select it alone only if no drag follows. */
  selectOnRelease: boolean;
}

function readDragLayout(list: HTMLDivElement, rows: readonly LayerRowInfo[]): DragLayout {
  const rect = list.getBoundingClientRect();
  const elements = list.querySelectorAll<HTMLElement>('[data-layer-id]');
  return {
    top: rect.top + list.clientTop,
    bottom: rect.bottom,
    scrollTop: list.scrollTop,
    rows: rows.map((row, index) => {
      const element = elements[index]!;
      const top = element.offsetTop;
      return { ...row, top, bottom: top + element.offsetHeight };
    }),
  };
}

function startDrag(doc: Document, rows: readonly DragRow[]): DragState {
  const ids = new Set(topSelectedLayers(doc).map((layer) => layer.id));
  const blocked = new Set<LayerId>();
  let movedDepth = Infinity;
  for (const { layer, depth } of rows) {
    if (depth <= movedDepth) movedDepth = Infinity;
    if (ids.has(layer.id)) movedDepth = depth;
    if (movedDepth !== Infinity) blocked.add(layer.id);
  }
  return {
    doc,
    ids,
    blocked,
    groupTargets:
      ids.size === 1 ? layerPairDropTargets(doc.layers, ids.values().next().value!) : new Set(),
    target: null,
    lineTop: null,
  };
}

function dragDocumentUnchanged(state: DragState): boolean {
  const latest = activeDocument(getAppStore().getState());
  return (
    latest?.id === state.doc.id &&
    latest.layers === state.doc.layers &&
    latest.selectedLayerIds === state.doc.selectedLayerIds &&
    latest.activeLayerId === state.doc.activeLayerId
  );
}

function detentMs(): number {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 0;
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--dur-detent');
  const ms = Number.parseFloat(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * The Layers dock module: header `LAYERS // n`, a BLEND / OPACITY compartment, one row per
 * layer (topmost first) and a footer with new / duplicate / delete. Click selects, Ctrl/Cmd-
 * click toggles, Shift-click selects a range, double-click renames, dragging rows reorders them.
 * With the list focused, ArrowUp/ArrowDown move the active layer, Enter renames it and
 * Delete/Backspace deletes the selected layers.
 */
export function LayersPanel() {
  const doc = useAppStore(activeDocument);
  const [editingId, setEditingId] = useState<LayerId | null>(null);
  const [notice, setNotice] = useState<LayerNotice | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pending = useRef<PendingPress | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const flipFrom = useRef<Map<LayerId, number> | null>(null);
  const detach = useRef<(() => void) | null>(null);
  const { trigger, tooltip } = useTooltip();

  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribeLayerNotices((next) => {
      setNotice(next);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => () => detach.current?.(), []);

  // Rows snap into their new place in --dur-detent after a drop (FLIP from the old offsets).
  useLayoutEffect(() => {
    const from = flipFrom.current;
    flipFrom.current = null;
    const list = listRef.current;
    if (!from || !list) return;
    const duration = detentMs();
    if (duration <= 0) return;
    for (const element of list.querySelectorAll<HTMLElement>('[data-layer-id]')) {
      const before = from.get(element.dataset.layerId!);
      if (before === undefined) continue;
      const delta = before - element.offsetTop;
      if (delta === 0 || typeof element.animate !== 'function') continue;
      element.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], {
        duration,
        easing: 'cubic-bezier(0.5, 0, 0.1, 1)',
      });
    }
  });

  const onSelect = useCallback((event: MouseEvent, layer: Layer) => {
    const toggle = isMacPlatform() ? event.metaKey : event.ctrlKey;
    if (event.shiftKey) rangeSelect(layer.id);
    else if (toggle) toggleSelect(layer.id);
    else if (pending.current?.selectOnRelease && pending.current.id === layer.id) return;
    else selectLayer(layer.id);
  }, []);

  const finishRename = useCallback((layer: Layer, name: string | null): boolean => {
    if (name !== null) {
      if (normalizeLayerName(name) === null) return false;
      renameLayer(layer.id, name);
    }
    setEditingId(null);
    listRef.current?.focus();
    return true;
  }, []);

  const onRowAction = useCallback((action: LayerRowAction, layer: Layer) => {
    const store = getAppStore();
    switch (action) {
      case 'delete':
        if (deleteLayers(store, layer.id)) listRef.current?.focus();
        break;
      case 'duplicate':
        duplicateLayers(store, layer.id);
        break;
      case 'group':
        groupLayers(store, layer.id);
        break;
      case 'ungroup':
        if (ungroupLayers(store, layer.id)) listRef.current?.focus();
        break;
    }
  }, []);

  const header = (count: number | null) => (
    <div className="dock-panel__header">
      <span className="caption layers-panel__title">
        LAYERS{count === null ? '' : ` // ${layerCountLabel(count)}`}
      </span>
    </div>
  );

  if (!doc) {
    return (
      <section className="slot slot--column grain" data-slot="layers" aria-label="Layers">
        {header(null)}
        <div className="dock-panel__body dot-matrix layers-panel__empty">
          <span className="layers-panel__message">NO DOCUMENT // FILE &gt; NEW (CTRL+N)</span>
        </div>
      </section>
    );
  }

  const rows = layerRows(doc.layers);
  const editing = editingId !== null && rows.some((row) => row.layer.id === editingId);
  const hasSelection = doc.activeLayerId !== null || doc.selectedLayerIds.length > 0;
  const locked = selectionHasLocked(doc);
  const canDelete = hasSelection && !locked && !wouldEmpty(doc);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('.layer-row__action')) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      stepActiveLayer(event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'Enter' && doc.activeLayerId !== null) {
      event.preventDefault();
      setEditingId(doc.activeLayerId);
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      deleteLayers();
    }
  };

  // ---------------------------------------------------------------- drag and drop

  const updateDrag = (next: DragState | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  // Compare in content coordinates so scroll changes don't require remeasuring the rows.
  const updateDropTarget = ({ clientY, layout }: PendingPress, state: DragState) => {
    const y = clientY - layout.top + layout.scrollTop;
    const rows = layout.rows;
    let index = rows.findIndex((row) => y < row.bottom);
    if (index === -1) index = rows.length - 1;
    const { layer, depth, top, bottom } = rows[index]!;
    const id = layer.id;
    let target: DragState['target'] = null;
    let lineTop: number | null = null;
    if (!state.blocked.has(id)) {
      const ratio = (y - top) / (bottom - top);
      let position: NonNullable<DragState['target']>['position'] = ratio < 0.5 ? 'above' : 'below';
      if (ratio >= 0.25 && ratio <= 0.75) {
        if (layer.kind === 'group') position = 'inside';
        else if (state.groupTargets.has(id)) position = 'group';
      }
      target = { id, position };
      if (position === 'above') lineTop = top;
      if (position === 'below') {
        // Place the line beneath the last visible descendant of an expanded group.
        while (index + 1 < rows.length && rows[index + 1]!.depth > depth) index += 1;
        lineTop = rows[index]!.bottom;
      }
    }
    if (
      state === dragRef.current &&
      target?.id === state.target?.id &&
      target?.position === state.target?.position
    ) {
      return;
    }
    updateDrag({ ...state, target, lineTop });
  };

  const endDrag = (drop: boolean) => {
    detach.current?.();
    detach.current = null;
    const state = dragRef.current;
    const press = pending.current;
    pending.current = null;
    updateDrag(null);
    if (!state) {
      if (drop && press?.selectOnRelease) selectLayer(press.id);
      return;
    }
    if (!drop || !press || !state.target || !dragDocumentUnchanged(state)) return;
    flipFrom.current = new Map(press.layout.rows.map(({ layer, top }) => [layer.id, top]));
    const { id, position } = state.target;
    const moved =
      position === 'group'
        ? groupLayerPair(state.ids.values().next().value!, id)
        : reorderLayer(id, position);
    if (!moved) flipFrom.current = null;
  };

  const onPointerMove = (event: PointerEvent) => {
    const press = pending.current;
    if (!press || event.pointerId !== press.pointerId) return;
    let state = dragRef.current;
    if (!state) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
      const latest = activeDocument(getAppStore().getState());
      if (!latest || latest.layers !== doc.layers || !latest.selectedLayerIds.includes(press.id)) {
        endDrag(false);
        return;
      }
      if (selectionHasLocked(latest)) {
        endDrag(false);
        refuse('LAYER LOCKED');
        return;
      }
      state = startDrag(latest, press.layout.rows);
    } else if (!dragDocumentUnchanged(state)) {
      endDrag(false);
      return;
    }
    press.clientY = event.clientY;
    updateDropTarget(press, state);
    const list = listRef.current;
    if (list) {
      if (event.clientY < press.layout.top + AUTOSCROLL_EDGE) list.scrollBy(0, -4);
      else if (event.clientY > press.layout.bottom - AUTOSCROLL_EDGE) list.scrollBy(0, 4);
    }
  };

  const onListPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || editing) return;
    const element = event.target as HTMLElement;
    if (element.closest('button, input')) return;
    const list = event.currentTarget;
    const row = element.closest<HTMLElement>('[data-layer-id]');
    if (!row) return;
    const id = row.dataset.layerId!;
    const plain = !(event.shiftKey || event.ctrlKey || event.metaKey);
    pending.current = {
      pointerId: event.pointerId,
      id,
      x: event.clientX,
      y: event.clientY,
      clientY: event.clientY,
      layout: readDragLayout(list, rows),
      selectOnRelease:
        plain && doc.selectedLayerIds.length > 1 && doc.selectedLayerIds.includes(id),
    };
    detach.current?.();
    const move = (e: PointerEvent) => onPointerMove(e);
    const up = (e: PointerEvent) => {
      if (e.pointerId === pending.current?.pointerId) endDrag(e.type === 'pointerup');
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && dragRef.current) {
        e.preventDefault();
        e.stopPropagation();
        endDrag(false);
      }
    };
    const scroll = () => {
      const press = pending.current;
      if (!press) return;
      press.layout.scrollTop = list.scrollTop;
      const state = dragRef.current;
      if (state) updateDropTarget(press, state);
    };
    const resize = () => endDrag(false);
    list.addEventListener('scroll', scroll);
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('keydown', key, true);
    detach.current = () => {
      list.removeEventListener('scroll', scroll);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', key, true);
    };
  };

  const selectedCount = topSelectedLayers(doc).length;
  const selectedIds = new Set(doc.selectedLayerIds);

  return (
    <section
      className="slot slot--column grain layers-panel"
      data-slot="layers"
      aria-label="Layers"
    >
      {header(countLayers(doc.layers))}
      <LayerProperties doc={doc} />
      {rows.length === 0 ? (
        <div className="dock-panel__body dot-matrix layers-panel__empty">
          <span className="layers-panel__message">NO LAYERS</span>
        </div>
      ) : (
        <div
          ref={listRef}
          className="dock-panel__body layers-panel__list"
          role="listbox"
          aria-label="Layer list"
          aria-multiselectable="true"
          aria-activedescendant={
            doc.activeLayerId === null ? undefined : `layer-row-${doc.activeLayerId}`
          }
          tabIndex={0}
          data-dragging={drag ? '' : undefined}
          onKeyDown={editing ? undefined : onKeyDown}
          onPointerDown={onListPointerDown}
        >
          {rows.map(({ layer, depth }) => (
            <LayerRow
              key={layer.id}
              layer={layer}
              depth={depth}
              active={layer.id === doc.activeLayerId}
              selected={selectedIds.has(layer.id)}
              editing={layer.id === editingId}
              dragging={drag?.ids.has(layer.id) ?? false}
              dropInside={drag?.target?.position === 'inside' && drag.target.id === layer.id}
              dropGroup={drag?.target?.position === 'group' && drag.target.id === layer.id}
              docWidth={doc.width}
              docHeight={doc.height}
              docId={doc.id}
              canDelete={depth > 0 || doc.layers.length > 1}
              onAction={onRowAction}
              onSelect={onSelect}
              onStartRename={setEditingId}
              onFinishRename={finishRename}
            />
          ))}
          {drag && drag.lineTop !== null ? (
            <div
              className="layers-panel__insert"
              aria-hidden="true"
              style={{ top: drag.lineTop - 1 }}
            />
          ) : null}
        </div>
      )}
      <div className="layers-panel__footer">
        <button
          type="button"
          className="layers-panel__action"
          aria-label="New layer"
          aria-keyshortcuts="Control+Shift+N"
          onClick={() => {
            addLayer();
          }}
          {...trigger('NEW LAYER (CTRL+SHIFT+N)')}
        >
          <PlusIcon />
        </button>
        <AdjustmentMenu />
        <button
          type="button"
          className="layers-panel__action"
          aria-label="Duplicate layers"
          aria-keyshortcuts="Control+J"
          disabled={!hasSelection}
          onClick={() => {
            duplicateLayers();
          }}
          {...trigger('DUPLICATE (CTRL+J)')}
        >
          <DuplicateIcon />
        </button>
        <button
          type="button"
          className="layers-panel__action"
          aria-label="Delete layers"
          aria-keyshortcuts="Delete"
          disabled={!canDelete}
          onClick={() => {
            deleteLayers();
          }}
          {...trigger(locked ? 'DELETE // LAYER LOCKED' : 'DELETE (DEL)')}
        >
          <TrashIcon />
        </button>
        <span className="layers-panel__readout" role="status" data-notice={notice ? '' : undefined}>
          {drag?.target?.position === 'group'
            ? 'RELEASE TO GROUP'
            : (notice ?? `${layerCountLabel(selectedCount)} SELECTED`)}
        </span>
      </div>
      {tooltip}
    </section>
  );
}
