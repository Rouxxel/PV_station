// File > Export: format (PNG keeps alpha, JPEG is flattened on white), JPEG quality and the output
// size, then the save dialog and the write. Failures show an error dialog naming the file.

import { useId, useState } from 'react';
import {
  DEFAULT_JPEG_QUALITY,
  exportImage,
  MAX_JPEG_QUALITY,
  MIN_JPEG_QUALITY,
  type ExportFormat,
  type ExportOptions,
} from '../../io/fileActions';
import { getAppStore, useAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { NumericField } from '../ui/NumericField';
import { openConfirm } from './ConfirmDialog';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const EXPORT_DIALOG_ID = 'export';

const FORMATS: readonly { value: ExportFormat; label: string; note: string }[] = [
  { value: 'png', label: 'PNG', note: 'ALPHA KEPT' },
  { value: 'jpeg', label: 'JPEG', note: 'ALPHA ON WHITE' },
];

/** The last confirmed choice, offered again the next time the dialog opens (this session). */
let lastOptions: ExportOptions = { format: 'png', quality: DEFAULT_JPEG_QUALITY };

/** Exports the active document with `options`; does nothing without one. */
export async function exportActiveDocument(options: ExportOptions): Promise<void> {
  const state = getAppStore().getState();
  const entry = state.activeDocumentId === null ? null : state.documents[state.activeDocumentId];
  if (!entry) return;
  // Buffers are replaced on edit, never mutated: a copy of the map is a consistent snapshot.
  const result = await exportImage(entry.doc, new Map(state.bufferStore), options);
  if (result.status === 'failed') {
    openConfirm({
      title: result.title,
      message: result.reason,
      actions: [{ label: 'OK', variant: 'primary' }],
    });
  }
}

function ExportDialog({ titleId, close }: DialogComponentProps) {
  const doc = useAppStore((state) =>
    state.activeDocumentId === null ? null : (state.documents[state.activeDocumentId]?.doc ?? null),
  );
  const [format, setFormat] = useState<ExportFormat>(lastOptions.format);
  const [quality, setQuality] = useState(lastOptions.quality);
  const formatLabelId = useId();
  const sizeId = useId();
  const note = FORMATS.find((option) => option.value === format)?.note;

  const run = () => {
    if (!doc) return;
    lastOptions = { format, quality };
    close();
    void exportActiveDocument(lastOptions);
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Export
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label" id={formatLabelId}>
            Format
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={formatLabelId}
          >
            {FORMATS.map((option) => (
              <Button
                key={option.value}
                latched={format === option.value}
                onClick={() => setFormat(option.value)}
              >
                {option.label}
              </Button>
            ))}
            <span className="dialog__message">{note}</span>
          </div>
          <span className="dialog-form__label">Quality</span>
          <div className="dialog-form__control">
            <NumericField
              label="Quality"
              hideLabel
              value={quality}
              min={MIN_JPEG_QUALITY}
              max={MAX_JPEG_QUALITY}
              defaultValue={DEFAULT_JPEG_QUALITY}
              width={64}
              disabled={format !== 'jpeg'}
              onChange={setQuality}
            />
          </div>
          <span className="dialog-form__label" id={sizeId}>
            Output
          </span>
          <output
            className="dialog-form__control dialog-form__label"
            aria-labelledby={sizeId}
            data-testid="export-size"
          >
            {doc ? `${doc.width} \u00d7 ${doc.height} PX // ${doc.ppi} PPI` : 'NO DOCUMENT'}
          </output>
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button onClick={() => close()}>Cancel</Button>
          <Button variant="primary" disabled={!doc} data-dialog-primary="" onClick={run}>
            Export…
          </Button>
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: EXPORT_DIALOG_ID,
  component: ExportDialog,
  width: 400,
};
