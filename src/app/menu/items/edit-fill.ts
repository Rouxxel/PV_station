// Edit > Fill… (Shift+F5) and Edit > Stroke… (PRD §2.6): each opens its dialog. Fill needs a
// paint target that accepts pixels (not locked, hidden or a non-pixel layer); Stroke also needs a
// selection.
//
// This module also registers the GPU fill engine for `state/actions/fill.ts`: a headless
// renderer (own WebGL2 context on a detached canvas, created on first use) runs the fill pass
// on the coverage block. Without WebGL2 the engine returns null and the CPU reference fills.

import { Renderer } from '../../../render/renderer';
import { canFill, canStroke, setFillEngine, type FillEngine } from '../../../state/actions/fill';
import { openDialog } from '../../../state/actions/ui';
import { FILL_DIALOG_ID } from '../../dialogs/FillDialog';
import { STROKE_DIALOG_ID } from '../../dialogs/StrokeDialog';
import type { MenuEntry } from '../menuModel';

let renderer: Renderer | null = null;
let unavailable = false;

function fillRenderer(): Renderer | null {
  if (renderer || unavailable) return renderer;
  if (typeof document === 'undefined') {
    unavailable = true;
    return null;
  }
  const next = new Renderer({ passes: [] });
  try {
    next.attach(document.createElement('canvas'));
    renderer = next;
  } catch {
    unavailable = true;
  }
  return renderer;
}

/** Fills with the GPU fill pass; null when there is no usable WebGL2 context. */
export const gpuFillEngine: FillEngine = (block, coverage, fill) =>
  fillRenderer()?.fillPixels(block, coverage, fill) ?? null;

const unregister = setFillEngine(gpuFillEngine);

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unregister();
    renderer?.dispose();
    renderer = null;
  });
}

export const items: readonly MenuEntry[] = [
  { type: 'separator', id: 'edit.fill-separator', menu: 'Edit', order: 50 },
  {
    id: 'edit.fill',
    menu: 'Edit',
    order: 60,
    label: 'Fill\u2026',
    shortcut: { keys: 'Shift+F5', context: 'global' },
    enabled: canFill,
    run: () => {
      openDialog(FILL_DIALOG_ID);
    },
  },
  {
    id: 'edit.stroke',
    menu: 'Edit',
    order: 70,
    label: 'Stroke\u2026',
    enabled: canStroke,
    run: () => {
      openDialog(STROKE_DIALOG_ID);
    },
  },
];
