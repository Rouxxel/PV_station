import { findLayer, updateLayer } from '../../../core/document/ops';
import { TEXT_FALLBACK_FAMILY } from '../../../io/textRasterizer';
import { commit } from '../../../state/actions/history';
import { createTextLayer } from '../../../state/actions/textLayers';
import { getAppStore, type AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function activeDoc(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? undefined : state.documents[id]?.doc;
}

function editableText(state: AppState) {
  const doc = activeDoc(state);
  if (!doc || doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  return layer?.kind === 'pixel' && layer.text && !layer.locked ? layer : null;
}

function rasterizeActiveText(): void {
  const store = getAppStore();
  const layer = editableText(store.getState());
  if (!layer) return;
  const { id, text } = layer;
  commit(
    {
      label: 'Rasterize Text',
      bytes: 0,
      apply: (doc) => updateLayer(doc, id, { text: undefined }),
      revert: (doc) => updateLayer(doc, id, { text }),
    },
    store,
  );
}

export const items: readonly MenuEntry[] = [
  {
    id: 'layer.new.text',
    menu: 'Layer',
    submenu: 'New',
    order: 12,
    label: 'Text Layer',
    enabled: (state) => activeDoc(state) !== undefined,
    run: () => {
      void createTextLayer({
        text: 'Text',
        fontFamily: TEXT_FALLBACK_FAMILY,
        fontSize: 24,
        color: [0, 0, 0, 255],
        alignment: 'left',
      });
    },
  },
  {
    id: 'layer.rasterize-text',
    menu: 'Layer',
    order: 35,
    label: 'Rasterize Text',
    enabled: (state) => editableText(state) !== null,
    run: rasterizeActiveText,
  },
];
