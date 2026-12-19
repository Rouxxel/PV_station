// Per-document view state (pan/zoom), kept beside the app store rather than in it: a viewport is
// view state, not document data, and it changes on every pan frame. Viewports are keyed by
// document id, so each tab keeps its own view across tab switches.

import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import type { Document } from '../../core/document/types';
import { actualPixels, fitToView, type Viewport } from '../../core/geometry/viewport';

interface ViewportState {
  /** Document id -> that document's viewport (absent until its view was first measured). */
  viewports: Readonly<Record<string, Viewport>>;
}

export const viewportStore = createStore<ViewportState>()(() => ({ viewports: {} }));

/** Free space kept around the document by "fit on screen", in CSS px per side. */
export const FIT_MARGIN = 16;

export function getViewport(docId: string): Viewport | undefined {
  return viewportStore.getState().viewports[docId];
}

export function setViewport(docId: string, viewport: Viewport): void {
  const { viewports } = viewportStore.getState();
  if (viewports[docId] === viewport) return;
  viewportStore.setState({ viewports: { ...viewports, [docId]: viewport } });
}

/** Forgets the viewports of documents that are no longer open. */
export function pruneViewports(openIds: readonly string[]): void {
  const { viewports } = viewportStore.getState();
  const keep = new Set(openIds);
  const stale = Object.keys(viewports).filter((id) => !keep.has(id));
  if (stale.length === 0) return;
  const next = { ...viewports };
  for (const id of stale) delete next[id];
  viewportStore.setState({ viewports: next });
}

/** React hook: the viewport of `docId`, or undefined (no document or not measured yet). */
export function useViewport(docId: string | null): Viewport | undefined {
  return useStore(viewportStore, (state) => (docId === null ? undefined : state.viewports[docId]));
}

/** Rounds the pan to whole device pixels so 100 % maps image pixels exactly onto screen pixels. */
export function snapPan(v: Viewport): Viewport {
  return Object.freeze({ ...v, panX: Math.round(v.panX), panY: Math.round(v.panY) });
}

/** "Fit on screen": the whole document centred with `FIT_MARGIN` around it. */
export function fitViewport(v: Viewport, doc: Pick<Document, 'width' | 'height'>): Viewport {
  return snapPan(fitToView(v, doc.width, doc.height, FIT_MARGIN));
}

/** "Actual pixels": 100 %, document centred. */
export function actualPixelsViewport(
  v: Viewport,
  doc: Pick<Document, 'width' | 'height'>,
): Viewport {
  return snapPan(actualPixels(v, doc.width, doc.height));
}

/** The view a newly shown document opens with: 100 % when it fits, else fit on screen. */
export function openingViewport(v: Viewport, doc: Pick<Document, 'width' | 'height'>): Viewport {
  const fit = fitViewport(v, doc);
  return fit.zoom >= 1 ? actualPixelsViewport(v, doc) : fit;
}
