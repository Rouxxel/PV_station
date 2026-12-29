// Eraser (E): the Brush in erase mode. On pixel layers it erases to transparency (alpha only;
// see `referenceStroke` in core/brush/dabs). Same options and `[` / `]` size steps as the Brush.

import { createPaintTool } from './brush';
import type { Tool } from './types';

export const tool: Tool = createPaintTool({
  id: 'eraser',
  label: 'Eraser',
  key: 'E',
  icon: 'eraser',
  cursor: 'var(--eraser-cursor, crosshair)',
  mode: 'erase',
});
