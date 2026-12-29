// Edit > Free Transform (Ctrl+T) and Edit > Transform > Flip Horizontal / Flip Vertical.
//
// Free Transform opens a session on the active pixel layer (or its selected pixels) and makes the
// toolbar-hidden transform tool active until the session ends, then returns to the tool that was
// active before. A Move float still open is committed first.
//
// The flips work while a session is open (they flip the box along its own axes) and also on
// their own: then they flip the layer content (or the selected pixels) in place as one
// `Free Transform` step.

import { commitMove, isFloating } from '../../../state/actions/move';
import {
  beginTransform,
  canTransform,
  commitTransform,
  flipTransform,
  isTransforming,
  TRANSFORM_TOOL_ID,
} from '../../../state/actions/transform';
import { getAppStore, type AppState, type AppStore } from '../../../state/store';
import { activateTool } from '../../../tools/registry';
import type { MenuEntry } from '../menuModel';

/** Opens Free Transform on the active document; true when a session started. */
export async function startFreeTransform(store: AppStore = getAppStore()): Promise<boolean> {
  if (isTransforming()) return false;
  if (isFloating()) void commitMove();
  const previous = store.getState().activeToolId;
  const back = previous === TRANSFORM_TOOL_ID ? 'move' : previous;
  const started = await beginTransform(store, {
    onEnd: () => {
      if (store.getState().activeToolId === TRANSFORM_TOOL_ID) activateTool(back, store);
    },
  });
  if (started) activateTool(TRANSFORM_TOOL_ID, store);
  return started;
}

async function flip(
  axis: 'horizontal' | 'vertical',
  store: AppStore = getAppStore(),
): Promise<void> {
  if (isTransforming()) {
    flipTransform(axis);
    return;
  }
  if (isFloating()) void commitMove();
  if (!(await beginTransform(store))) return;
  flipTransform(axis);
  void commitTransform();
}

const canFlip = (state: AppState) => isTransforming() || canTransform(state);

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'edit.transform-separator', menu: 'Edit', order: 80 },
  {
    id: 'edit.free-transform',
    menu: 'Edit',
    order: 90,
    label: 'Free Transform',
    shortcut: { keys: 'Ctrl+T', context: 'global' },
    enabled: canTransform,
    run: () => {
      void startFreeTransform();
    },
  },
  {
    id: 'edit.transform.flip-horizontal',
    menu: 'Edit',
    submenu: 'Transform',
    order: 100,
    label: 'Flip Horizontal',
    enabled: canFlip,
    run: () => flip('horizontal'),
  },
  {
    id: 'edit.transform.flip-vertical',
    menu: 'Edit',
    submenu: 'Transform',
    order: 110,
    label: 'Flip Vertical',
    enabled: canFlip,
    run: () => flip('vertical'),
  },
];
