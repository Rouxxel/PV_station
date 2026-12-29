import type { BufferId, Document } from '../../core/document/types';
import { FILTER_LABELS, type Filter, type FilterImage } from '../../core/filters/filters';
import { runFilterWorker } from '../filterWorker';
import { getAppStore, type AppState, type AppStore } from '../store';
import { commitImageOp } from './imageOps';
import { resolveTarget } from './paint';
import { activeSelection, isQuickMaskState } from './selection';

interface FilterTarget {
  doc: Document;
  bufferId: BufferId;
  image: FilterImage;
}

export function filterTarget(state: AppState): FilterTarget | null {
  const id = state.activeDocumentId;
  if (id === null || isQuickMaskState(state)) return null;
  const doc = state.documents[id]?.doc;
  if (!doc) return null;
  const target = resolveTarget(doc);
  if (!target) return null;
  const { bufferId, width, height, offsetX, offsetY } = target;
  const pixels = state.bufferStore.get(bufferId);
  if (!pixels || pixels.length !== width * height * 4) return null;
  return {
    doc,
    bufferId,
    image: { pixels, width, height, offsetX, offsetY, selection: activeSelection(doc) },
  };
}

export function canApplyFilter(state: AppState): boolean {
  return filterTarget(state) !== null;
}

export type FilterResult = 'applied' | 'unchanged' | 'stale';

/** Commits only against the document, layer, selection and original buffer captured by the dialog. */
export async function applyFilter(
  target: FilterTarget,
  filter: Filter,
  signal: AbortSignal,
  store: AppStore = getAppStore(),
): Promise<FilterResult> {
  const { doc, bufferId, image } = target;
  const current = ({ activeDocumentId, documents, bufferStore }: AppState) =>
    activeDocumentId === doc.id &&
    documents[doc.id]?.doc === doc &&
    bufferStore.get(bufferId) === image.pixels;
  const valid = (state: AppState) => current(state) && !isQuickMaskState(state);
  if (signal.aborted || !valid(store.getState())) return 'stale';

  // Abort immediately, even if the user switches away and back before the worker replies.
  const work = new AbortController();
  const unsubscribe = store.subscribe((state) => {
    if (!valid(state)) work.abort();
  });
  const abort = () => work.abort();
  signal.addEventListener('abort', abort, { once: true });
  let pixels: FilterImage['pixels'] | null;
  try {
    pixels = await runFilterWorker(image, filter, work.signal);
  } catch (error) {
    if (work.signal.aborted) return 'stale';
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
  }

  if (work.signal.aborted || !valid(store.getState())) return 'stale';
  if (!pixels) return 'unchanged';
  return commitImageOp(
    FILTER_LABELS[filter.kind],
    doc,
    { doc, buffers: new Map([[bufferId, pixels]]) },
    store,
  )
    ? 'applied'
    : 'stale';
}
