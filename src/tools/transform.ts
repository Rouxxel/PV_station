// Free Transform input (Edit > Free Transform, Ctrl+T). Not a toolbar tool: the Edit menu opens
// a session (`state/actions/transform`) and makes this hidden tool active until the session
// ends, so the canvas routes pointer and key input here and the options bar shows the numeric
// fields with Commit / Cancel.
//
// - Drag a handle to scale: proportional by default, Shift = free aspect, Alt = from the centre.
// - Drag just outside a corner to rotate about the centre (Shift = 15° steps).
// - Drag inside the box to move (Shift keeps the dominant axis); arrow keys nudge 1 px, Shift 10.
// - Enter commits, Escape cancels. Any other key (a shortcut such as Ctrl+Z) commits first and
//   is then let through, as Move does with its float. Switching tools commits.

import type { ResampleMethod } from '../core/geometry/resample';
import {
  hitTestTransform,
  quadBounds,
  rotateByDrag,
  scaleByHandle,
  transformQuad,
  type TransformFields,
  type TransformHit,
} from '../core/geometry/transform';
import type { Point } from '../core/geometry/viewport';
import { activeSelection } from '../state/actions/selection';
import {
  cancelTransform,
  commitTransform,
  isTransforming,
  setTransformFields,
  transformSizeUnit,
  transformState,
  TRANSFORM_OPTION_KEYS as KEYS,
  TRANSFORM_TOOL_ID,
} from '../state/actions/transform';
import { dragDelta, nudgeDelta } from './move';
import {
  clearSnapDragLines,
  snapDragPoint,
  snapDragRect,
  type ToolSnapOptions,
} from './shared/snapping';
import type { Tool, ToolContext, ToolOption, ToolPointer } from './types';

/** Handle grab radius and the rotate zone beyond it, in CSS px. */
export const HANDLE_GRAB_PX = 6;
export const ROTATE_REACH_PX = 18;

/** Keys that never commit: modifiers held for drags and Space (pan). */
const PASSIVE_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', ' ']);

const INTERPOLATION_CHOICES: readonly { value: ResampleMethod; label: string }[] = [
  { value: 'nearest', label: 'Nearest Neighbour' },
  { value: 'bilinear', label: 'Bilinear' },
  { value: 'bicubic', label: 'Bicubic' },
];

const LIMIT = 1_000_000;

/** The options bar fields; W/H show the session's unit (%, or px). */
function optionsSchema(): readonly ToolOption[] {
  const sizeUnit = transformSizeUnit() === 'px' ? 'px' : '%';
  const size = { type: 'number', min: -LIMIT, max: LIMIT, step: 0.01, decimals: 2 } as const;
  return [
    { ...size, key: KEYS.x, label: 'X', unit: 'px', decimals: 1, default: 0 },
    { ...size, key: KEYS.y, label: 'Y', unit: 'px', decimals: 1, default: 0 },
    { ...size, key: KEYS.width, label: 'W', unit: sizeUnit, default: 100 },
    { ...size, key: KEYS.height, label: 'H', unit: sizeUnit, default: 100 },
    {
      type: 'select',
      key: KEYS.unit,
      label: 'Units',
      choices: [
        { value: 'percent', label: '%' },
        { value: 'px', label: 'px' },
      ],
      default: 'percent',
    },
    {
      type: 'number',
      key: KEYS.angle,
      label: 'Angle',
      min: -180,
      max: 180,
      step: 0.01,
      decimals: 1,
      unit: '°',
      default: 0,
    },
    {
      type: 'select',
      key: KEYS.interpolation,
      label: 'Interpolation',
      choices: INTERPOLATION_CHOICES,
      default: 'bicubic',
    },
  ];
}

interface Drag {
  pointerId: number;
  hit: TransformHit;
  start: TransformFields;
  from: Point;
}

/** CSS px per document px for the context's viewport. */
function cssPerDocPx(ctx: ToolContext): number {
  return ctx.viewport.zoom / ctx.viewport.devicePixelRatio;
}

/** What a press at `p` would grab in the open session (screen tolerances), or null. */
export function transformHitAt(p: ToolPointer, ctx: ToolContext): TransformHit | null {
  const state = transformState();
  if (!state) return null;
  const scale = cssPerDocPx(ctx);
  return hitTestTransform(
    state.source,
    state.fields,
    { x: p.docX, y: p.docY },
    { tolerance: HANDLE_GRAB_PX / scale, rotateReach: ROTATE_REACH_PX / scale },
  );
}

/** Snap targets for the open session, leaving out the pixels being transformed themselves. */
function transformSnapOptions(ctx: ToolContext): ToolSnapOptions {
  const id = ctx.doc.activeLayerId;
  return {
    excludeLayerIds: id === null ? [] : [id],
    // With a selection the session transforms that selection: it must not snap to itself.
    selection: activeSelection(ctx.doc) === null,
  };
}

function dragFields(drag: Drag, p: ToolPointer, ctx: ToolContext): TransformFields | null {
  const state = transformState();
  if (!state) return null;
  const to = { x: p.docX, y: p.docY };
  const snapOptions = transformSnapOptions(ctx);
  switch (drag.hit.kind) {
    case 'scale': {
      // A handle drag is driven by the pointer, so snapping the pointer snaps the dragged edge
      // or corner while preserving the opposite-handle/centre anchoring of the scale gesture.
      const snapped = snapDragPoint(ctx, to, snapOptions);
      return scaleByHandle(
        state.source,
        drag.start,
        drag.hit.handle,
        { x: snapped.x, y: snapped.y },
        {
          proportional: !p.shiftKey,
          fromCentre: p.altKey,
        },
      );
    }
    case 'rotate':
      clearSnapDragLines();
      return rotateByDrag(drag.start, drag.from, to, p.shiftKey);
    case 'move': {
      const [dx, dy] = dragDelta(to.x - drag.from.x, to.y - drag.from.y, p.shiftKey);
      const moved = { ...drag.start, x: drag.start.x + dx, y: drag.start.y + dy };
      const bounds = quadBounds(transformQuad(state.source, moved));
      const constrained = p.shiftKey ? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y') : null;
      const snapped = snapDragRect(ctx, bounds, {
        ...snapOptions,
        ...(constrained ? { axes: [constrained] as const } : {}),
      });
      return { ...moved, x: moved.x + snapped.dx, y: moved.y + snapped.dy };
    }
  }
}

function createTransformTool(): Tool {
  let drag: Drag | null = null;

  const update = (p: ToolPointer, ctx: ToolContext) => {
    if (!drag || p.pointerId !== drag.pointerId) return;
    const next = dragFields(drag, p, ctx);
    if (next) setTransformFields(next);
  };

  return {
    id: TRANSFORM_TOOL_ID,
    label: 'Free Transform',
    hidden: true,
    cursor: 'default',
    get optionsSchema() {
      return optionsSchema();
    },
    optionsActions: [
      {
        key: 'commit',
        label: 'Commit transform',
        icon: 'commit',
        run: () => {
          void commitTransform();
        },
      },
      {
        key: 'cancel',
        label: 'Cancel transform',
        icon: 'cancel',
        run: () => cancelTransform(),
      },
    ],
    onDeactivate() {
      drag = null;
      clearSnapDragLines();
      // Switching tools commits; the session must not switch tools back.
      if (isTransforming()) void commitTransform({ restoreTool: false });
    },
    onPointerDown(p, ctx) {
      drag = null;
      if (p.pointerType === 'mouse' && (p.buttons & 1) === 0) return;
      const state = transformState();
      const hit = transformHitAt(p, ctx);
      if (!state || !hit) return;
      drag = { pointerId: p.pointerId, hit, start: state.fields, from: { x: p.docX, y: p.docY } };
    },
    onPointerMove: update,
    onPointerUp(p, ctx) {
      update(p, ctx);
      if (drag && p.pointerId === drag.pointerId) drag = null;
      clearSnapDragLines();
    },
    onKey(e) {
      if (e.type !== 'keydown' || !isTransforming()) return false;
      if (e.key === 'Enter') {
        drag = null;
        clearSnapDragLines();
        void commitTransform();
        return true;
      }
      if (e.key === 'Escape') {
        drag = null;
        clearSnapDragLines();
        cancelTransform();
        return true;
      }
      const delta = e.ctrlKey || e.altKey || e.metaKey ? null : nudgeDelta(e.key, e.shiftKey);
      const state = transformState();
      if (delta && state) {
        if (!drag) {
          const { fields } = state;
          setTransformFields({ ...fields, x: fields.x + delta[0], y: fields.y + delta[1] });
        }
        return true;
      }
      if (!PASSIVE_KEYS.has(e.key)) {
        drag = null;
        clearSnapDragLines();
        void commitTransform();
      }
      return false;
    },
  };
}

export const tool: Tool = createTransformTool();
