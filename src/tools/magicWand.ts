// Magic Wand (W): a click selects the pixels similar to the clicked one (PRD §2.4).
//
// The sample source is either All Layers (the CPU reference composite of the visible document,
// straight RGBA8) or Current Layer (the active pixel layer's own straight RGBA, placed in
// document space; outside its bounds counts as transparent; no opacity, mask or blending). The
// coverage comes from `floodFill` (tolerance 0–255, contiguous, anti-alias) and is combined into
// the selection through `state/actions/selection` like a marquee: New/Add/Subtract/Intersect,
// with Shift = Add, Alt = Subtract, Shift+Alt = Intersect when a selection exists. One click =
// one undoable `Magic Wand` step.
//
// Large documents are sampled and flood-filled in a worker.
//
// A click outside the document deselects in New mode and does nothing otherwise. Documents the
// CPU compositor cannot handle yet (groups, clipping, adjustments) are ignored for All Layers.

import { MAX_TOLERANCE } from '../core/selection/floodFill';
import type { SelectionMode } from '../core/selection/selection';
import type { WandSampleSource } from '../core/selection/wandSource';
import { activeSelection, applyRasterSelection, deselect } from '../state/actions/selection';
import { marqueeMode } from './marquee';
import type { Tool } from './types';

export {
  compositeSource,
  layerSource,
  wandSource,
  type WandSampleSource,
} from '../core/selection/wandSource';

export const MAGIC_WAND_LABEL = 'Magic Wand';

const MODES: readonly SelectionMode[] = ['new', 'add', 'subtract', 'intersect'];

export const tool: Tool = {
  id: 'magic-wand',
  label: MAGIC_WAND_LABEL,
  shortcut: { keys: 'W', context: 'canvas' },
  cursor: 'crosshair',
  icon: 'magic-wand',
  optionsSchema: [
    {
      type: 'select',
      key: 'mode',
      label: 'Mode',
      choices: [
        { value: 'new', label: 'New' },
        { value: 'add', label: 'Add' },
        { value: 'subtract', label: 'Subtract' },
        { value: 'intersect', label: 'Intersect' },
      ],
      default: 'new',
    },
    {
      type: 'number',
      key: 'tolerance',
      label: 'Tolerance',
      min: 0,
      max: MAX_TOLERANCE,
      step: 1,
      default: 32,
    },
    { type: 'toggle', key: 'antiAlias', label: 'Anti-alias', default: true },
    { type: 'toggle', key: 'contiguous', label: 'Contiguous', default: true },
    {
      type: 'select',
      key: 'sampleLayers',
      label: 'Sample',
      choices: [
        { value: 'all', label: 'All Layers' },
        { value: 'current', label: 'Current Layer' },
      ],
      default: 'all',
    },
  ],
  onPointerDown(p, ctx) {
    if ((p.buttons & 1) === 0 && p.pointerType === 'mouse') return;
    const store = ctx.actions.store;
    const doc = ctx.doc;
    const option = String(ctx.options.mode) as SelectionMode;
    const { mode } = marqueeMode(
      MODES.includes(option) ? option : 'new',
      p.shiftKey,
      p.altKey,
      activeSelection(doc) !== null,
    );
    const x = Math.floor(p.docX);
    const y = Math.floor(p.docY);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) {
      if (mode === 'new') deselect(store);
      return;
    }
    const source: WandSampleSource = ctx.options.sampleLayers === 'current' ? 'current' : 'all';
    applyRasterSelection(
      {
        kind: 'wand',
        source,
        x,
        y,
        options: {
          tolerance: Number(ctx.options.tolerance),
          contiguous: ctx.options.contiguous !== false,
          antiAlias: ctx.options.antiAlias !== false,
        },
      },
      mode,
      0,
      MAGIC_WAND_LABEL,
      store,
    );
  },
};
