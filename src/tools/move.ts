// Move (V): dragging moves the active layer, or, with a selection, the selected pixels of the
// active pixel layer (lifted, previewed while dragging, committed on release or Enter). Shift
// constrains the drag to the horizontal or vertical axis. Arrow keys nudge by 1 px, Shift+arrow
// by 10 px, one history step per nudge; Escape drops a drag in progress. The work happens in
// `state/actions/move`.

import { beginMove, cancelMove, endMove, isMoving, moveTo, nudge } from '../state/actions/move';
import type { Tool, ToolContext, ToolPointer } from './types';

export const NUDGE_PX = 1;
export const SHIFT_NUDGE_PX = 10;

const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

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

function createMoveTool(): Tool {
  let drag: { pointerId: number; x: number; y: number } | null = null;

  const finish = () => {
    drag = null;
    if (isMoving()) void endMove();
  };

  return {
    id: 'move',
    label: 'Move',
    shortcut: { keys: 'V', context: 'canvas' },
    cursor: 'move',
    icon: 'move',
    optionsSchema: [],
    onDeactivate: finish,
    onPointerDown(p: ToolPointer, ctx: ToolContext) {
      if (p.pointerType === 'mouse' && (p.buttons & 1) === 0) return;
      if (drag) cancelMove();
      drag = null;
      if (!beginMove(ctx.actions.store)) return;
      drag = { pointerId: p.pointerId, x: p.docX, y: p.docY };
    },
    onPointerMove(p: ToolPointer) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      moveTo(...dragDelta(p.docX - drag.x, p.docY - drag.y, p.shiftKey));
    },
    onPointerUp(p: ToolPointer) {
      if (!drag || p.pointerId !== drag.pointerId) return;
      moveTo(...dragDelta(p.docX - drag.x, p.docY - drag.y, p.shiftKey));
      finish();
    },
    onKey(e: KeyboardEvent, ctx: ToolContext) {
      if (e.type !== 'keydown') return false;
      if (e.key === 'Enter' && isMoving()) {
        finish();
        return true;
      }
      if (e.key === 'Escape' && isMoving()) {
        drag = null;
        cancelMove();
        return true;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return false;
      const delta = nudgeDelta(e.key, e.shiftKey);
      if (!delta || drag) return false;
      void nudge(delta[0], delta[1], ctx.actions.store);
      return true;
    },
  };
}

export const tool: Tool = createMoveTool();
