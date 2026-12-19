// Zoom (Z): click zooms in one preset step about the clicked point, Alt-click zooms out.

import { zoomIn, zoomOut } from '../core/geometry/viewport';
import type { Tool } from './types';

export const tool: Tool = {
  id: 'zoom',
  label: 'Zoom',
  shortcut: { keys: 'Z', context: 'canvas' },
  cursor: 'zoom-in',
  icon: 'zoom',
  optionsSchema: [],
  onPointerDown(p, ctx) {
    const at = { x: p.screenX, y: p.screenY };
    const current = ctx.view.viewport;
    ctx.view.setViewport(p.altKey ? zoomOut(current, at) : zoomIn(current, at));
  },
};
