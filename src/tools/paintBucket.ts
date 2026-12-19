// Paint Bucket (G, shares the Gradient slot): a click fills the region of similar colour around
// the clicked pixel with the foreground colour (PRD §2.6).
//
// - Region: `floodFill` (tolerance 0–255, contiguous or global, anti-alias) on the Magic Wand's
//   sample source (`wandSource`: the All Layers composite, cached while pixels are unchanged, or
//   the active layer's own pixels in document space), multiplied by the selection's coverage
//   when a selection exists.
// - Fill: `fillRegion` in `state/actions/fill` with the foreground colour, opacity and blend mode:
//   same paint target (layer pixels or mask grey), GPU engine / CPU fallback and refusals as
//   Edit > Fill (locked, hidden or non-pixel targets and Quick Mask do nothing). One click = one
//   undoable `Paint Bucket` pixel step; a click that changes no pixel records nothing.
// - A click outside the document, or on a source that cannot be sampled, does nothing.

import { parseHex } from '../core/color/convert';
import type { BlendMode } from '../core/document/types';
import { floodFill, MAX_TOLERANCE } from '../core/selection/floodFill';
import { fillRegion } from '../state/actions/fill';
import { wandSource, type WandSampleSource } from './magicWand';
import type { Tool, ToolOptionValues } from './types';

export const PAINT_BUCKET_LABEL = 'Paint Bucket';

const BLEND_MODES: readonly { value: BlendMode; label: string }[] = [
  { value: 'normal', label: 'Normal' },
  { value: 'darken', label: 'Darken' },
  { value: 'multiply', label: 'Multiply' },
  { value: 'color-burn', label: 'Color Burn' },
  { value: 'lighten', label: 'Lighten' },
  { value: 'screen', label: 'Screen' },
  { value: 'color-dodge', label: 'Color Dodge' },
  { value: 'overlay', label: 'Overlay' },
  { value: 'soft-light', label: 'Soft Light' },
  { value: 'hard-light', label: 'Hard Light' },
  { value: 'difference', label: 'Difference' },
  { value: 'exclusion', label: 'Exclusion' },
];

function blendModeOf(options: ToolOptionValues): BlendMode {
  const value = String(options.blendMode);
  return BLEND_MODES.find((m) => m.value === value)?.value ?? 'normal';
}

function opacityOf(options: ToolOptionValues): number {
  const value = Number(options.opacity);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value / 100)) : 1;
}

export const tool: Tool = {
  id: 'paint-bucket',
  label: PAINT_BUCKET_LABEL,
  shortcut: { keys: 'G', context: 'canvas' },
  group: 'gradient',
  cursor: 'crosshair',
  icon: 'paint-bucket',
  optionsSchema: [
    {
      type: 'number',
      key: 'tolerance',
      label: 'Tolerance',
      min: 0,
      max: MAX_TOLERANCE,
      step: 1,
      default: 32,
    },
    { type: 'toggle', key: 'contiguous', label: 'Contiguous', default: true },
    { type: 'toggle', key: 'antiAlias', label: 'Anti-alias', default: true },
    {
      type: 'number',
      key: 'opacity',
      label: 'Opacity',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      default: 100,
    },
    { type: 'select', key: 'blendMode', label: 'Mode', choices: BLEND_MODES, default: 'normal' },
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
    const { doc, options } = ctx;
    const x = Math.floor(p.docX);
    const y = Math.floor(p.docY);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) return;
    const rgb = parseHex(ctx.colors.fg);
    if (!rgb) return;
    const store = ctx.actions.store;
    const source: WandSampleSource = options.sampleLayers === 'current' ? 'current' : 'all';
    const rgba = wandSource(doc, store.getState().bufferStore, source);
    if (!rgba) return;
    const coverage = floodFill(rgba, doc.width, doc.height, x, y, {
      tolerance: Number(options.tolerance),
      contiguous: options.contiguous !== false,
      antiAlias: options.antiAlias !== false,
    });
    void fillRegion(
      PAINT_BUCKET_LABEL,
      coverage,
      {
        color: [rgb.r, rgb.g, rgb.b],
        opacity: opacityOf(options),
        blendMode: blendModeOf(options),
      },
      store,
    );
  },
};
