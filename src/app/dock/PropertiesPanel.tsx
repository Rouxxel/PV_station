import { findLayer } from '../../core/document/ops';
import type { AdjustmentLayer, Document } from '../../core/document/types';
import { ADJUSTMENT_LAYER_NAMES } from '../../state/actions/adjustments';
import {
  useAppStore,
  type AppState,
  type BufferStore,
  type DocumentEntry,
} from '../../state/store';
import { CurvesControls } from './adjustments/CurvesControls';
import { ExposureControls } from './adjustments/ExposureControls';
import { ExtendedControls } from './adjustments/ExtendedControls';
import { HslControls } from './adjustments/HslControls';
import { LevelsControls } from './adjustments/LevelsControls';
import { TextLayerControls } from './TextLayerControls';
import './PropertiesPanel.css';

function activeDocumentEntry(state: AppState): DocumentEntry | null {
  const id = state.activeDocumentId;
  return id === null ? null : (state.documents[id] ?? null);
}

function activeLayer(doc: Document | null) {
  return doc && doc.activeLayerId !== null ? findLayer(doc.layers, doc.activeLayerId) : undefined;
}

function adjustmentBody(
  layer: AdjustmentLayer,
  doc: Document,
  buffers: BufferStore,
  revision: DocumentEntry,
) {
  const disabled = layer.locked;
  const adjustment = layer.adjustment;
  switch (adjustment.type) {
    case 'hsl':
      return <HslControls layerId={layer.id} params={adjustment.params} disabled={disabled} />;
    case 'exposure':
      return <ExposureControls layerId={layer.id} params={adjustment.params} disabled={disabled} />;
    case 'curves':
      return <CurvesControls layerId={layer.id} params={adjustment.params} disabled={disabled} />;
    case 'levels':
      return (
        <LevelsControls
          layerId={layer.id}
          params={adjustment.params}
          disabled={disabled}
          doc={doc}
          buffers={buffers}
          revision={revision}
        />
      );
    default:
      return (
        <ExtendedControls
          key={layer.id}
          layerId={layer.id}
          adjustment={adjustment}
          disabled={disabled}
        />
      );
  }
}

/** Properties dock for adjustment and editable text layers. */
export function PropertiesPanel() {
  const entry = useAppStore(activeDocumentEntry);
  const buffers = useAppStore((state) => state.bufferStore);
  const doc = entry?.doc ?? null;
  const layer = activeLayer(doc);
  const adjustment = layer?.kind === 'adjustment' ? layer : null;
  const text = layer?.kind === 'pixel' && layer.text;
  let body = null;
  if (adjustment && doc && entry) body = adjustmentBody(adjustment, doc, buffers, entry);
  if (layer && text) {
    body = (
      <TextLayerControls key={layer.id} layerId={layer.id} source={text} disabled={layer.locked} />
    );
  }
  return (
    <section className="slot slot--column grain" data-slot="properties" aria-label="Properties">
      <div className="dock-panel__header">
        <span className="caption">
          PROPERTIES
          {adjustment
            ? ` // ${ADJUSTMENT_LAYER_NAMES[adjustment.adjustment.type].toUpperCase()}`
            : ''}
          {text ? ' // TEXT' : ''}
        </span>
      </div>
      <div
        className={`dock-panel__body properties-panel__body${body ? '' : ' dot-matrix'}`}
        data-adjustment={adjustment?.adjustment.type}
      >
        {body}
      </div>
    </section>
  );
}
