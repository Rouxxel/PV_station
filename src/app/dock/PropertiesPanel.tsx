import { findLayer } from '../../core/document/ops';
import type { AdjustmentLayer, Document } from '../../core/document/types';
import { ADJUSTMENT_LAYER_NAMES } from '../../state/actions/adjustments';
import { useAppStore, type AppState } from '../../state/store';
import { ExposureControls } from './adjustments/ExposureControls';
import { HslControls } from './adjustments/HslControls';
import './PropertiesPanel.css';

function activeDocument(state: AppState): Document | null {
  const id = state.activeDocumentId;
  return id === null ? null : (state.documents[id]?.doc ?? null);
}

function activeAdjustmentLayer(doc: Document | null): AdjustmentLayer | null {
  if (!doc || doc.activeLayerId === null) return null;
  const layer = findLayer(doc.layers, doc.activeLayerId);
  return layer?.kind === 'adjustment' ? layer : null;
}

function adjustmentBody(layer: AdjustmentLayer) {
  const disabled = layer.locked;
  const adjustment = layer.adjustment;
  switch (adjustment.type) {
    case 'hsl':
      return <HslControls layerId={layer.id} params={adjustment.params} disabled={disabled} />;
    case 'exposure':
      return <ExposureControls layerId={layer.id} params={adjustment.params} disabled={disabled} />;
    case 'curves':
    case 'levels':
      // Their layers already render and round-trip with identity or saved params; the panel
      // explains the editor gap instead of offering dead controls.
      return (
        <div className="properties-panel__placeholder dot-matrix">
          <span>CONTROLS IN THE NEXT UPDATE</span>
        </div>
      );
  }
}

/**
 * Properties dock module. Pixel layers and groups intentionally have no properties editor yet;
 * adjustment layers expose their non-destructive controls here.
 */
export function PropertiesPanel() {
  const doc = useAppStore(activeDocument);
  const layer = activeAdjustmentLayer(doc);
  const body = layer ? adjustmentBody(layer) : null;
  return (
    <section className="slot slot--column grain" data-slot="properties" aria-label="Properties">
      <div className="dock-panel__header">
        <span className="caption">
          PROPERTIES
          {layer ? ` // ${ADJUSTMENT_LAYER_NAMES[layer.adjustment.type].toUpperCase()}` : ''}
        </span>
      </div>
      <div
        className={`dock-panel__body properties-panel__body${body ? '' : ' dot-matrix'}`}
        data-adjustment={layer?.adjustment.type}
      >
        {body}
      </div>
    </section>
  );
}
