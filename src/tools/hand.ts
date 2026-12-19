// Hand (H): dragging pans the view 1:1 with the pointer, no easing or inertia. Space held over
// the canvas makes it the temporary tool from any other tool (handled by the canvas view).

import { panBy } from '../core/geometry/viewport';
import type { Tool, ToolContext, ToolPointer } from './types';

/** The drag in progress: its pointer and the last canvas position applied. */
let drag: { pointerId: number; x: number; y: number } | null = null;

function follow(p: ToolPointer, ctx: ToolContext): void {
  if (!drag || p.pointerId !== drag.pointerId) return;
  const dx = p.screenX - drag.x;
  const dy = p.screenY - drag.y;
  drag = { pointerId: p.pointerId, x: p.screenX, y: p.screenY };
  if (dx !== 0 || dy !== 0) ctx.view.setViewport(panBy(ctx.view.viewport, dx, dy));
}

export const tool: Tool = {
  id: 'hand',
  label: 'Hand',
  shortcut: { keys: 'H', context: 'canvas' },
  cursor: 'grab',
  icon: 'hand',
  optionsSchema: [],
  onDeactivate() {
    drag = null;
  },
  onPointerDown(p) {
    drag = { pointerId: p.pointerId, x: p.screenX, y: p.screenY };
  },
  onPointerMove: follow,
  onPointerUp(p, ctx) {
    follow(p, ctx);
    drag = null;
  },
};
