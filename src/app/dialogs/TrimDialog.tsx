// Image > Trim…: choose whether the uniform border is transparent or matches the top-left
// pixel, plus the sides to trim (all on by default), then `trimDocument` as one undoable step.

import { useState } from 'react';
import type { TrimBasedOn, TrimOptions } from '../../core/document/imageOps';
import { trimDocument } from '../../state/actions/imageOps';
import { Button } from '../ui/Button';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';
import { DialogSelect, type SelectChoices } from './FillDialog';
import { activeDocument, refitView } from './ImageSizeDialog';

export const TRIM_DIALOG_ID = 'trim';

const BASED_ON_CHOICES: SelectChoices<TrimBasedOn> = [
  { value: 'transparent', label: 'Transparent Pixels' },
  { value: 'top-left-pixel', label: 'Top Left Pixel Colour' },
];

type TrimSide = 'top' | 'bottom' | 'left' | 'right';

const SIDES: readonly { id: TrimSide; label: string }[] = [
  { id: 'top', label: 'Top' },
  { id: 'bottom', label: 'Bottom' },
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
];

let lastOptions: TrimOptions = {
  basedOn: 'transparent',
  top: true,
  bottom: true,
  left: true,
  right: true,
};

function TrimDialog({ titleId, close }: DialogComponentProps) {
  const [doc] = useState(activeDocument);
  const [basedOn, setBasedOn] = useState(lastOptions.basedOn);
  const [sides, setSides] = useState<Record<TrimSide, boolean>>({
    top: lastOptions.top,
    bottom: lastOptions.bottom,
    left: lastOptions.left,
    right: lastOptions.right,
  });
  const anySide = SIDES.some((side) => sides[side.id]);
  const valid = doc !== null && anySide;

  const setSide = (side: TrimSide, checked: boolean) => {
    setSides((current) => ({ ...current, [side]: checked }));
  };

  const apply = async () => {
    if (!valid || doc === null) return;
    const options: TrimOptions = { basedOn, ...sides };
    lastOptions = options;
    close();
    const done = await trimDocument(options);
    if (done) refitView(doc.id);
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Trim
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label">Based On</span>
          <div className="dialog-form__control">
            <DialogSelect<TrimBasedOn>
              label="Trim based on"
              value={basedOn}
              choices={BASED_ON_CHOICES}
              onChange={setBasedOn}
              data-testid="trim-based-on"
            />
          </div>
          <span className="dialog-form__label">Sides</span>
          <div className="dialog-form__control" style={{ flexWrap: 'wrap' }}>
            {SIDES.map((side) => (
              <label
                key={side.id}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  minHeight: 20,
                  gap: 'var(--sp-1)',
                  cursor: 'default',
                }}
              >
                <input
                  type="checkbox"
                  className="trim-checkbox"
                  checked={sides[side.id]}
                  data-testid={`trim-${side.id}`}
                  data-autofocus={side.id === 'top' ? '' : undefined}
                  onChange={(event) => setSide(side.id, event.target.checked)}
                />
                <span className="dialog-form__label">{side.label}</span>
              </label>
            ))}
          </div>
          {!anySide ? (
            <p className="dialog-form__note dialog__message dialog__message--error" role="alert">
              NO SIDES SELECTED
            </p>
          ) : null}
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button onClick={() => close()}>Cancel</Button>
          <Button variant="primary" disabled={!valid} data-dialog-primary="" onClick={apply}>
            OK
          </Button>
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: TRIM_DIALOG_ID,
  component: TrimDialog,
  width: 360,
};
