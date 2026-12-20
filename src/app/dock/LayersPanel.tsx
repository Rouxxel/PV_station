import {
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
import { parentOf, removeLayer } from '../../core/document/tree';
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
  renameLayer,
  reorderLayer,
  selectLayer,
  selectionHasLocked,
  setBlendMode,
  setLocked,
  setOpacity,
  setVisible,
  stepActiveLayer,
  subscribeLayerNotices,
  toggleSelect,
  topSelectedLayers,
  type DropPosition,
  type LayerNotice,
} from '../../state/actions/layers';
import { ADJUSTMENT_LAYER_NAMES, addAdjustmentLayer } from '../../state/actions/adjustments';
import { setGroupCollapsed } from '../../state/actions/groups';
import { isMacPlatform } from '../shortcuts';
import { getAppStore, useAppStore, type AppState } from '../../state/store';
import { useTooltip } from '../toolbar/tooltip';
import { Fader } from '../ui/Fader';
import { LayerRow } from './LayerRow';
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

function DuplicateIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 5.5h8v8h-8z" />
      <path d="M5.5 2.5h8v8" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.5h11M6 4.5v-2h4v2M3.5 4.5l1 9h7l1-9" />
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

interface DragState {
  ids: LayerId[];
  target: { id: LayerId; position: DropPosition } | null;
  /** Insertion line offset inside the list content, CSS px. */
  lineTop: number;
}

interface PendingPress {
  pointerId: number;
  id: LayerId;
  x: number;
  y: number;
  /** Plain press on a row of a multi-selection: select it alone only if no drag follows. */
  selectOnRelease: boolean;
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
  const buffers = useAppStore((state) => state.bufferStore);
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
      const delta = before - element.getBoundingClientRect().top;
      if (delta === 0 || typeof element.animate !== 'function') continue;
      element.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], {
        duration,
        easing: 'cubic-bezier(0.5, 0, 0.1, 1)',
      });
    }
  });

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

  const onSelect = (event: MouseEvent, layer: Layer) => {
    const toggle = isMacPlatform() ? event.metaKey : event.ctrlKey;
    if (event.shiftKey) rangeSelect(layer.id);
    else if (toggle) toggleSelect(layer.id);
    else if (pending.current?.selectOnRelease && pending.current.id === layer.id) return;
    else selectLayer(layer.id);
  };

  const finishRename = (layer: Layer, name: string | null): boolean => {
    if (name !== null) {
      if (normalizeLayerName(name) === null) return false;
      renameLayer(layer.id, name);
    }
    setEditingId(null);
    listRef.current?.focus();
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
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

  // ---------------------------------------------------------------- drag reorder

  const updateDrag = (next: DragState | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  /**
   * Drop target under the pointer. Pixel rows split in half; on a group row the central band
   * means "inside the group", while the outer quarters remain ordinary above/below insertions.
   */
  const dropTarget = (clientY: number, ids: readonly LayerId[]): DragState['target'] => {
    const list = listRef.current;
    const current = getAppStore().getState();
    const latest = activeDocument(current);
    if (!list || !latest) return null;
    const elements = [...list.querySelectorAll<HTMLElement>('[data-layer-id]')];
    if (elements.length === 0) return null;
    let element = elements.find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return clientY >= rect.top && clientY < rect.bottom;
    });
    let position: DropPosition;
    if (element) {
      const rect = element.getBoundingClientRect();
      const ratio = (clientY - rect.top) / rect.height;
      if (element.dataset.kind === 'group') {
        position = ratio < 0.25 ? 'above' : ratio > 0.75 ? 'below' : 'inside';
      } else {
        position = ratio < 0.5 ? 'above' : 'below';
      }
    } else if (clientY < elements[0]!.getBoundingClientRect().top) {
      element = elements[0]!;
      position = 'above';
    } else {
      element = elements.at(-1)!;
      position = 'below';
    }
    const id = element.dataset.layerId!;
    // Not onto a moved layer, nor inside a moved group.
    let walk: LayerId | null = id;
    while (walk !== null) {
      if (ids.includes(walk)) return null;
      walk = parentOf(latest.layers, walk)?.id ?? null;
    }
    return { id, position };
  };

  /** Insertion line offset: the top of the target row, or the bottom of its last visible child. */
  const lineOffset = (target: NonNullable<DragState['target']>): number => {
    const list = listRef.current!;
    const elements = [...list.querySelectorAll<HTMLElement>('[data-layer-id]')];
    const index = elements.findIndex((element) => element.dataset.layerId === target.id);
    const element = elements[index]!;
    if (target.position === 'above') return element.offsetTop;
    let last = index;
    const depth = rows[index]?.depth ?? 0;
    while (last + 1 < rows.length && rows[last + 1]!.depth > depth) last += 1;
    const end = elements[last]!;
    return end.offsetTop + end.offsetHeight;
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
    if (!drop || !state.target) return;
    const list = listRef.current;
    if (list) {
      flipFrom.current = new Map(
        [...list.querySelectorAll<HTMLElement>('[data-layer-id]')].map((element) => [
          element.dataset.layerId!,
          element.getBoundingClientRect().top,
        ]),
      );
    }
    if (!reorderLayer(state.target.id, state.target.position)) flipFrom.current = null;
  };

  const onPointerMove = (event: PointerEvent) => {
    const press = pending.current;
    if (!press || event.pointerId !== press.pointerId) return;
    let state = dragRef.current;
    if (!state) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
      const latest = activeDocument(getAppStore().getState());
      if (!latest || !latest.selectedLayerIds.includes(press.id)) {
        endDrag(false);
        return;
      }
      if (selectionHasLocked(latest)) {
        setNotice('LAYER LOCKED');
        window.setTimeout(() => setNotice(null), NOTICE_MS);
        pending.current = null;
        detach.current?.();
        return;
      }
      state = { ids: topSelectedLayers(latest).map((layer) => layer.id), target: null, lineTop: 0 };
    }
    const list = listRef.current;
    if (list) {
      const rect = list.getBoundingClientRect();
      if (event.clientY < rect.top + AUTOSCROLL_EDGE) list.scrollTop -= 4;
      else if (event.clientY > rect.bottom - AUTOSCROLL_EDGE) list.scrollTop += 4;
    }
    const target = dropTarget(event.clientY, state.ids);
    updateDrag({
      ...state,
      target,
      lineTop: target && target.position !== 'inside' ? lineOffset(target) : 0,
    });
  };

  const onListPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || editing) return;
    const element = event.target as HTMLElement;
    if (element.closest('button, input')) return;
    const row = element.closest<HTMLElement>('[data-layer-id]');
    if (!row) return;
    const id = row.dataset.layerId!;
    const plain = !(event.shiftKey || event.ctrlKey || event.metaKey);
    pending.current = {
      pointerId: event.pointerId,
      id,
      x: event.clientX,
      y: event.clientY,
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
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('keydown', key, true);
    detach.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', key, true);
    };
  };

  const selectedCount = topSelectedLayers(doc).length;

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
              selected={doc.selectedLayerIds.includes(layer.id)}
              editing={layer.id === editingId}
              dragging={drag?.ids.includes(layer.id) ?? false}
              dropInside={drag?.target?.position === 'inside' && drag.target.id === layer.id}
              docWidth={doc.width}
              docHeight={doc.height}
              buffers={buffers}
              onSelect={onSelect}
              onToggleVisible={(target) => {
                setVisible(target.id, !target.visible);
              }}
              onToggleLocked={(target) => {
                setLocked(target.id, !target.locked);
              }}
              onToggleCollapse={(target) => {
                if (target.kind === 'group') setGroupCollapsed(target.id, !target.collapsed);
              }}
              onStartRename={(target) => setEditingId(target.id)}
              onFinishRename={finishRename}
            />
          ))}
          {drag?.target && drag.target.position !== 'inside' ? (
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
          {notice ?? `${layerCountLabel(selectedCount)} SELECTED`}
        </span>
      </div>
      {tooltip}
    </section>
  );
}
