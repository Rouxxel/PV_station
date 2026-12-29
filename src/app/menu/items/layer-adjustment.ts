// Layer > New Adjustment Layer: non-destructive adjustment layers.

import type { AdjustmentParams } from '../../../core/document/types';
import {
  ADJUSTMENT_LAYER_NAMES,
  ADJUSTMENT_TYPES,
  addAdjustmentLayer,
} from '../../../state/actions/adjustments';
import type { AppState } from '../../../state/store';
import type { MenuEntry } from '../menuModel';

function hasDocument(state: AppState): boolean {
  return state.activeDocumentId !== null && state.documents[state.activeDocumentId] !== undefined;
}

function item(type: AdjustmentParams['type'], order: number): MenuEntry {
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

export const items: readonly MenuEntry[] = ADJUSTMENT_TYPES.map((type, index) =>
  item(type, 12 + index),
);
