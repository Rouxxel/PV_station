// Layer > New Adjustment Layer: non-destructive HSL, Curves, Levels and Exposure layers.

import type { AdjustmentType } from '../../../core/adjustments/types';
import { ADJUSTMENT_LAYER_NAMES, addAdjustmentLayer } from '../../../state/actions/adjustments';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function hasDocument(state: AppState): boolean {
  return state.activeDocumentId !== null && state.documents[state.activeDocumentId] !== undefined;
}

function item(type: AdjustmentType, order: number): MenuEntry {
  return {
    id: `layer.adjustment.${type}`,
    menu: 'Layer',
    submenu: 'New Adjustment Layer',
    order,
    label: ADJUSTMENT_LAYER_NAMES[type],
    enabled: hasDocument,
    run: () => {
      addAdjustmentLayer(type);
    },
  };
}

export const items: readonly MenuEntry[] = [
  item('hsl', 12),
  item('curves', 13),
  item('levels', 14),
  item('exposure', 15),
];
