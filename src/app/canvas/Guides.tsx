// Guide interaction on the canvas (PRD §2.7). Drawing is `render/passes/guides.pass.ts`; the
// document changes are `state/actions/guides.ts`.
//
// - New guide: a primary drag that starts on a ruler (`startGuideDrag`, called by `Rulers.tsx`):
//   the top ruler makes a horizontal guide (axis `y`), the left ruler a vertical one (axis `x`).
//   It is created where the pointer is released over the canvas; released anywhere else, nothing.
// - Move: with any tool, a primary press within `GUIDE_HIT_SCREEN_PX` of a guide drags that
//   guide (the cursor shows `ew-resize` / `ns-resize` while hovering it) instead of reaching the
//   tool. Not while guides are hidden or locked, or while Space (temporary Hand) is held.
// - Delete: release a moved guide off the canvas (back onto a ruler or outside the canvas area).
// - Escape during a drag cancels it. Positions are whole document pixels, unless the guide snaps
//   (View > Snap) to the document edges or centre, a layer's bounds or the selection bounds.

import { useEffect } from 'react';
import type { Guide } from '../../core/document/types';
import { snapTargets, snapValue } from '../../core/geometry/snapping';
import { docToScreen, screenToDoc } from '../../core/geometry/viewport';
import { setGuideDrag, setGuidesVisible } from '../../render/passes/guides.pass';
import {
  canCreateGuide,
  canDragGuides,
  createGuide,
  deleteGuide,
  moveGuideTo,
} from '../../state/actions/guides';
import { showGuides } from '../../state/actions/ui';
import { getAppStore, type AppStore } from '../../state/store';
import { getViewport } from './viewportState';

/** A press this close to a guide (CSS px, across the guide) picks it up. */
export const GUIDE_HIT_SCREEN_PX = 3;

const SURFACE_SELECTOR = '[data-slot="canvas-surface"]';
const PASTEBOARD_SELECTOR = '[data-slot="canvas"]';

function surfaceElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>(SURFACE_SELECTOR);
}

function activeView(store: AppStore) {
  const state = store.getState();
  const id = state.activeDocumentId;
  const doc = id === null ? undefined : state.documents[id]?.doc;
  const viewport = id === null ? undefined : getViewport(id);
  return doc && viewport ? { doc, viewport, snap: state.ui.snap } : null;
}

/**
 * The guide position for a pointer at client (`clientX`, `clientY`), or null when the pointer is
 * not over the canvas. Whole document px, or a snap target within the snap threshold.
 */
export function guidePositionAt(
  axis: Guide['axis'],
  clientX: number,
  clientY: number,
  store: AppStore = getAppStore(),
): number | null {
  const view = activeView(store);
  const surface = surfaceElement();
  if (!view || !surface) return null;
  const rect = surface.getBoundingClientRect();
  if (
    clientX < rect.left ||
    clientX >= rect.right ||
    clientY < rect.top ||
    clientY >= rect.bottom
  ) {
    return null;
  }
  const { viewport, doc } = view;
  const point = screenToDoc(viewport, { x: clientX - rect.left, y: clientY - rect.top });
  const raw = axis === 'x' ? point.x : point.y;
  const snapped = snapValue(raw, axis, snapTargets(doc, { guides: false }), {
    zoom: viewport.zoom,
    devicePixelRatio: viewport.devicePixelRatio,
    enabled: view.snap,
  });
  return snapped.target ? snapped.value : Math.round(raw);
}

/** The guide nearest to the client point within `GUIDE_HIT_SCREEN_PX`, if guides can be dragged. */
export function guideAt(
  clientX: number,
  clientY: number,
  store: AppStore = getAppStore(),
): Guide | null {
  if (!canDragGuides(store.getState())) return null;
  const view = activeView(store);
  const surface = surfaceElement();
  if (!view || !surface) return null;
  const rect = surface.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  if (sx < 0 || sy < 0 || sx >= rect.width || sy >= rect.height) return null;
  let best: Guide | null = null;
  let bestDistance = Infinity;
  for (const guide of view.doc.guides) {
    const at = docToScreen(view.viewport, { x: guide.position, y: guide.position });
    const distance = Math.abs(guide.axis === 'x' ? at.x - sx : at.y - sy);
    if (distance <= GUIDE_HIT_SCREEN_PX && distance < bestDistance) {
      best = guide;
      bestDistance = distance;
    }
  }
  return best;
}

export interface GuideDragStart {
  axis: Guide['axis'];
  /** The guide being moved, or null for a new guide. */
  guideId: string | null;
  pointerId: number;
  clientX: number;
  clientY: number;
  /** Receives the pointer capture, so the drag's events never reach a tool. */
  captureTarget: Element;
}

let dragActive = false;

/** Whether a guide drag is in progress. */
export function isGuideDragActive(): boolean {
  return dragActive;
}

/**
 * Runs one guide drag until the pointer is released (create / move / delete as described at
 * the top of this file) or Escape cancels it. Ignored while another guide drag runs.
 */
export function startGuideDrag(start: GuideDragStart, store: AppStore = getAppStore()): boolean {
  if (dragActive) return false;
  const state = store.getState();
  if (start.guideId === null ? !canCreateGuide(state) : !canDragGuides(state)) return false;
  dragActive = true;
  const { axis, guideId, pointerId, captureTarget } = start;
  try {
    captureTarget.setPointerCapture(pointerId);
  } catch {
    // Synthetic pointers may not be capturable; the window listeners below still see them.
  }
  let position = guidePositionAt(axis, start.clientX, start.clientY, store);
  setGuideDrag({ axis, guideId, position });

  const finish = () => {
    dragActive = false;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('keydown', onKey, true);
    try {
      if (captureTarget.hasPointerCapture(pointerId))
        captureTarget.releasePointerCapture(pointerId);
    } catch {
      // Already released.
    }
    setGuideDrag(null);
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    position = guidePositionAt(axis, event.clientX, event.clientY, store);
    setGuideDrag({ axis, guideId, position });
  };
  const onUp = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    position = guidePositionAt(axis, event.clientX, event.clientY, store);
    finish();
    if (guideId === null) {
      if (position !== null && createGuide(axis, position, store) !== null) showGuides(store);
    } else if (position === null) {
      deleteGuide(guideId, store);
    } else {
      moveGuideTo(guideId, position, store);
    }
  };
  const onCancel = (event: PointerEvent) => {
    if (event.pointerId === pointerId) finish();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish();
  };
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true);
  window.addEventListener('keydown', onKey, true);
  return true;
}

function guideCursor(guide: Guide): string {
  return guide.axis === 'x' ? 'ew-resize' : 'ns-resize';
}

/**
 * Wires guide hovering and dragging on the canvas and keeps the guides overlay in step with
 * View > Show Guides. Renders nothing; mounted once over the canvas area by the workspace,
 * independently of the rulers (moving guides works with the rulers hidden).
 */
export function Guides() {
  useEffect(() => {
    const store = getAppStore();
    setGuidesVisible(store.getState().ui.guidesVisible);
    const unsubscribe = store.subscribe((state) => setGuidesVisible(state.ui.guidesVisible));

    const pasteboard = document.querySelector<HTMLElement>(PASTEBOARD_SELECTOR);
    let spaceHeld = false;
    /** The cursor we set on the canvas surface, and the one it replaced. */
    let hoverCursor: { set: string; previous: string } | null = null;

    const setHover = (guide: Guide | null) => {
      const surface = surfaceElement();
      if (!surface) return;
      if (guide) {
        const cursor = guideCursor(guide);
        if (hoverCursor?.set === cursor && surface.style.cursor === cursor) return;
        const previous = hoverCursor ? hoverCursor.previous : surface.style.cursor;
        surface.style.cursor = cursor;
        hoverCursor = { set: cursor, previous };
      } else if (hoverCursor) {
        // Only restore when nobody changed the cursor meanwhile (e.g. a tool switch).
        if (surface.style.cursor === hoverCursor.set) surface.style.cursor = hoverCursor.previous;
        hoverCursor = null;
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || spaceHeld || isGuideDragActive()) return;
      const guide = guideAt(event.clientX, event.clientY, store);
      if (!guide || !pasteboard) return;
      // Capture phase on the pasteboard: the canvas (and the active tool) never sees this press.
      event.preventDefault();
      event.stopPropagation();
      startGuideDrag(
        {
          axis: guide.axis,
          guideId: guide.id,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          captureTarget: pasteboard,
        },
        store,
      );
    };
    const onPointerMove = (event: PointerEvent) => {
      if (isGuideDragActive()) return;
      if (event.buttons !== 0 || spaceHeld) {
        setHover(null);
        return;
      }
      setHover(guideAt(event.clientX, event.clientY, store));
    };
    const onPointerLeave = () => setHover(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') {
        spaceHeld = true;
        setHover(null);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') spaceHeld = false;
    };
    const onBlur = () => {
      spaceHeld = false;
    };

    pasteboard?.addEventListener('pointerdown', onPointerDown, true);
    pasteboard?.addEventListener('pointermove', onPointerMove, true);
    pasteboard?.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      unsubscribe();
      setHover(null);
      pasteboard?.removeEventListener('pointerdown', onPointerDown, true);
      pasteboard?.removeEventListener('pointermove', onPointerMove, true);
      pasteboard?.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  return null;
}
