import { useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { Layer, LayerId } from '../../core/document/types';
import {
  layerRows,
  rangeSelect,
  renameLayer,
  normalizeLayerName,
  selectLayer,
  setLocked,
  setVisible,
  stepActiveLayer,
  toggleSelect,
} from '../../state/actions/layers';
import { isMacPlatform } from '../shortcuts';
import { useAppStore, type AppState } from '../../state/store';
import { LayerRow } from './LayerRow';
import './LayersPanel.css';

function activeDocument(state: AppState) {
  const id = state.activeDocumentId;
  return id === null ? null : (state.documents[id]?.doc ?? null);
}

/** Zero-padded to at least two digits (`LAYERS // 08`). */
export function layerCountLabel(count: number): string {
  return String(count).padStart(2, '0');
}

function countLayers(layers: readonly Layer[]): number {
  let count = 0;
  for (const layer of layers) {
    count += 1;
    if (layer.kind === 'group') count += countLayers(layer.children);
  }
  return count;
}

/**
 * The Layers dock module: header `LAYERS // n` and one row per layer, topmost first. Click
 * selects, Ctrl/Cmd-click toggles, Shift-click selects a range, double-click renames. With the
 * list focused, ArrowUp/ArrowDown move the active layer and Enter renames it.
 */
export function LayersPanel() {
  const doc = useAppStore(activeDocument);
  const buffers = useAppStore((state) => state.bufferStore);
  const [editingId, setEditingId] = useState<LayerId | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const header = (count: number | null) => (
    <div className="dock-panel__header">
      <span className="caption layers-panel__title">
        LAYERS{count === null ? '' : ` // ${layerCountLabel(count)}`}
      </span>
    </div>
  );

  if (!doc) {
    return (
      <section className="slot slot--column grain" data-slot="layers" aria-label="Layers">
        {header(null)}
        <div className="dock-panel__body dot-matrix layers-panel__empty">
          <span className="layers-panel__message">NO DOCUMENT // FILE &gt; NEW (CTRL+N)</span>
        </div>
      </section>
    );
  }

  const rows = layerRows(doc.layers);
  const editing = editingId !== null && rows.some((row) => row.layer.id === editingId);

  const onSelect = (event: MouseEvent, layer: Layer) => {
    const toggle = isMacPlatform() ? event.metaKey : event.ctrlKey;
    if (event.shiftKey) rangeSelect(layer.id);
    else if (toggle) toggleSelect(layer.id);
    else selectLayer(layer.id);
  };

  const finishRename = (layer: Layer, name: string | null): boolean => {
    if (name !== null) {
      if (normalizeLayerName(name) === null) return false;
      renameLayer(layer.id, name);
    }
    setEditingId(null);
    listRef.current?.focus();
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      stepActiveLayer(event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'Enter' && doc.activeLayerId !== null) {
      event.preventDefault();
      setEditingId(doc.activeLayerId);
    }
  };

  return (
    <section
      className="slot slot--column grain layers-panel"
      data-slot="layers"
      aria-label="Layers"
    >
      {header(countLayers(doc.layers))}
      {rows.length === 0 ? (
        <div className="dock-panel__body dot-matrix layers-panel__empty">
          <span className="layers-panel__message">NO LAYERS</span>
        </div>
      ) : (
        <div
          ref={listRef}
          className="dock-panel__body layers-panel__list"
          role="listbox"
          aria-label="Layer list"
          aria-multiselectable="true"
          aria-activedescendant={
            doc.activeLayerId === null ? undefined : `layer-row-${doc.activeLayerId}`
          }
          tabIndex={0}
          onKeyDown={editing ? undefined : onKeyDown}
        >
          {rows.map(({ layer, depth }) => (
            <LayerRow
              key={layer.id}
              layer={layer}
              depth={depth}
              active={layer.id === doc.activeLayerId}
              selected={doc.selectedLayerIds.includes(layer.id)}
              editing={layer.id === editingId}
              docWidth={doc.width}
              docHeight={doc.height}
              buffers={buffers}
              onSelect={onSelect}
              onToggleVisible={(target) => {
                setVisible(target.id, !target.visible);
              }}
              onToggleLocked={(target) => {
                setLocked(target.id, !target.locked);
              }}
              onStartRename={(target) => setEditingId(target.id)}
              onFinishRename={finishRename}
            />
          ))}
        </div>
      )}
    </section>
  );
}
