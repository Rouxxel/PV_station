// Move (V): dragging moves the active layer, or, with a selection, the selected pixels of the
// active pixel layer. Shift constrains the drag to the horizontal or vertical axis. Arrow keys
// nudge by 1 px, Shift+arrow by 10 px. A layer move is one history step per drag or nudge;
// selected pixels float across drags and nudges until committed as one step by Enter, a tool
// switch, any other forwarded key (so Ctrl+Z commits, then undoes the move) or a press outside
// the canvas (menus, panels, tabs). Escape drops the whole float or drag. The work happens in
// `state/actions/move`.

import { findLayer } from '../core/document/ops';
import type { Rect } from '../core/document/types';
import {
  beginMove,
  cancelMove,
  commitMove,
  endMove,
  isFloating,
  isMoving,
  moveTo,
  nudge,
} from '../state/actions/move';
import { activeSelection } from '../state/actions/selection';
import { clearSnapDragLines, snapDragRect, type ToolSnapOptions } from './shared/snapping';
import type { Tool, ToolContext, ToolPointer } from './types';

export const NUDGE_PX = 1;
export const SHIFT_NUDGE_PX = 10;

const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Keys that never commit a float: modifiers held for nudges/shortcuts and Space (pan). */
const PASSIVE_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', ' ']);

/** The nudge (dx, dy) in document px for an arrow key, or null for any other key. */
export function nudgeDelta(key: string, shiftKey: boolean): [number, number] | null {
  const direction = ARROWS[key];
  if (!direction) return null;
  const step = shiftKey ? SHIFT_NUDGE_PX : NUDGE_PX;
  return [direction[0] * step, direction[1] * step];
}

/** Total drag offset; Shift keeps only the dominant axis. */
export function dragDelta(dx: number, dy: number, shiftKey: boolean): [number, number] {
  if (!shiftKey) return [dx, dy];
  return Math.abs(dx) >= Math.abs(dy) ? [dx, 0] : [0, dy];
}

let outsideWatch = false;

interface MoveDrag {
  pointerId: number;
  x: number;
  y: number;
  rect: Rect;
  targetOptions: ToolSnapOptions;
}

/** The geometry a Move drag translates: the layer bounds, or the floating selection's bounds. */
function moveGeometry(ctx: ToolContext): { rect: Rect; targetOptions: ToolSnapOptions } | null {
  const id = ctx.doc.activeLayerId;
  const layer = id === null ? null : findLayer(ctx.doc.layers, id);
  if (!layer || layer.kind !== 'pixel') return null;
  const selection = activeSelection(ctx.doc);
  const rect = selection
    ? { ...selection.bounds }
    : { x: layer.offsetX, y: layer.offsetY, width: layer.width, height: layer.height };
  return {
    rect,
    targetOptions: {
      excludeLayerIds: [layer.id],
      // A floating selection must not snap to itself; otherwise it sticks in place.
      selection: selection === null,
    },
  };
}

/**
 * Commits a float before a press outside the canvas acts (menus, panels, document tabs), so
 * their commands see the committed pixels. Installed once, on the first float.
 */
function watchOutsidePresses(): void {
  if (outsideWatch || typeof window === 'undefined') return;
  outsideWatch = true;
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!isFloating()) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-slot="canvas"]')) return;
      void commitMove();
    },
    { capture: true },
  );
}

function createMoveTool(): Tool {
  let drag: MoveDrag | null = null;

  const update = (p: ToolPointer, ctx: ToolContext) => {
    if (!drag || p.pointerId !== drag.pointerId) return;
    const [dx, dy] = dragDelta(p.docX - drag.x, p.docY - drag.y, p.shiftKey);
    const candidate = { ...drag.rect, x: drag.rect.x + dx, y: drag.rect.y + dy };
    const constrained = p.shiftKey ? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y') : null;
    const snapped = snapDragRect(ctx, candidate, {
      ...drag.targetOptions,
      ...(constrained ? { axes: [constrained] as const } : {}),
    });
    moveTo(dx + snapped.dx, dy + snapped.dy);
  };

  const endDrag = () => {
    drag = null;
    clearSnapDragLines();
    void endMove();
    if (isFloating()) watchOutsidePresses();
  };

  const commitAll = () => {
    drag = null;
    clearSnapDragLines();
    if (isMoving()) void commitMove();
  };

  return {
    id: 'move',
    label: 'Move',
    shortcut: { keys: 'V', context: 'canvas' },
    cursor: 'move',
    icon: 'move',
    optionsSchema: [],
    onDeactivate: commitAll,
    onPointerDown(p: ToolPointer, ctx: ToolContext) {
      if (p.pointerType === 'mouse' && (p.buttons & 1) === 0) return;
      drag = null;
      // Reverts a drag still open (another pointer) and continues an open float.
      if (!beginMove(ctx.actions.store)) return;
      const geometry = moveGeometry(ctx);
      if (!geometry) return;
      drag = { pointerId: p.pointerId, x: p.docX, y: p.docY, ...geometry };
    },
    onPointerMove: update,
    onPointerUp(p: ToolPointer, ctx: ToolContext) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      update(p, ctx);
      endDrag();
    },
    onKey(e: KeyboardEvent, ctx: ToolContext) {
      if (e.type !== 'keydown') return false;
      if (e.key === 'Enter' && isMoving()) {
        commitAll();
        return true;
      }
      if (e.key === 'Escape' && isMoving()) {
        drag = null;
        clearSnapDragLines();
        cancelMove();
        return true;
      }
      const delta = e.ctrlKey || e.altKey || e.metaKey ? null : nudgeDelta(e.key, e.shiftKey);
      if (delta) {
        if (drag) return false;
        void nudge(delta[0], delta[1], ctx.actions.store);
        if (isFloating()) watchOutsidePresses();
        return true;
      }
      // Any other key may run a command (Ctrl+Z, Ctrl+D, ...): commit first, then let it through.
      if (isFloating() && !PASSIVE_KEYS.has(e.key)) commitAll();
      return false;
    },
  };
}

export const tool: Tool = createMoveTool();
