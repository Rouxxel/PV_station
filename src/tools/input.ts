// PointerEvent -> ToolPointer. Expands coalesced events so fast strokes keep every sample,
// normalises pressure and converts canvas CSS offsets to document coordinates.

import { isMacPlatform } from '../app/shortcuts';
import { screenToDoc, type Viewport } from '../core/geometry/viewport';
import type { ToolPointer } from './types';

/** The part of `DOMRect` needed: the canvas element's top-left corner in client CSS px. */
export interface CanvasRectLike {
  readonly left: number;
  readonly top: number;
}

/** The `PointerEvent` fields read here (a real event satisfies it). */
export type PointerEventLike = Pick<
  PointerEvent,
  | 'clientX'
  | 'clientY'
  | 'pressure'
  | 'pointerType'
  | 'buttons'
  | 'shiftKey'
  | 'altKey'
  | 'ctrlKey'
  | 'metaKey'
  | 'timeStamp'
  | 'pointerId'
> & { getCoalescedEvents?: () => PointerEventLike[] };

/**
 * Pressure in 0..1. Mouse and touch always press fully (1). A pen keeps its reported value,
 * including 0 while a button is held; a missing or NaN value becomes 0.5 while pressed (the
 * Pointer Events default for active buttons) and 0 otherwise.
 */
export function normalizePressure(sample: PointerEventLike): number {
  if (sample.pointerType !== 'pen') return 1;
  const reported = sample.pressure;
  if (typeof reported !== 'number' || !Number.isFinite(reported)) {
    return sample.buttons !== 0 ? 0.5 : 0;
  }
  return Math.min(1, Math.max(0, reported));
}

function toPointer(
  sample: PointerEventLike,
  viewport: Viewport,
  rect: CanvasRectLike,
  isMac: boolean,
): ToolPointer {
  const screenX = sample.clientX - rect.left;
  const screenY = sample.clientY - rect.top;
  const doc = screenToDoc(viewport, { x: screenX, y: screenY });
  return {
    docX: doc.x,
    docY: doc.y,
    screenX,
    screenY,
    pressure: normalizePressure(sample),
    pointerType: sample.pointerType,
    buttons: sample.buttons,
    shiftKey: sample.shiftKey,
    altKey: sample.altKey,
    ctrlKey: isMac ? sample.metaKey : sample.ctrlKey,
    timeStamp: sample.timeStamp,
    pointerId: sample.pointerId,
  };
}

/**
 * The tool pointers of one event: every coalesced sample in order, or the event itself when the
 * browser reports none. `canvasRect` is the canvas's `getBoundingClientRect()`.
 */
export function toToolPointers(
  event: PointerEventLike,
  viewport: Viewport,
  canvasRect: CanvasRectLike,
  isMac: boolean = isMacPlatform(),
): ToolPointer[] {
  const coalesced = event.getCoalescedEvents?.() ?? [];
  const samples = coalesced.length > 0 ? coalesced : [event];
  return samples.map((sample) => toPointer(sample, viewport, canvasRect, isMac));
}
