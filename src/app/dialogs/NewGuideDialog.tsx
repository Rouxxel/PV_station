// View > New Guide…: orientation (Horizontal / Vertical) and a position in document pixels, then
// `createGuide` (one undoable step). The position field keeps the typed text as-is so an invalid
// value is shown and rejected instead of silently clamped; Enter applies the primary action. The
// last orientation and position are remembered for the session.

import { useId, useState } from 'react';
import type { Guide } from '../../core/document/types';
import { createGuide, MAX_GUIDE_POSITION } from '../../state/actions/guides';
import { showGuides } from '../../state/actions/ui';
import { Button } from '../ui/Button';
import { formatValue, parseValue } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const NEW_GUIDE_DIALOG_ID = 'new-guide';

const ORIENTATIONS: readonly { axis: Guide['axis']; label: string }[] = [
  { axis: 'y', label: 'Horizontal' },
  { axis: 'x', label: 'Vertical' },
];

let lastAxis: Guide['axis'] = 'y';
let lastPosition = 0;

/** The typed position when it is a number (up to 3 decimals) within ±`MAX_GUIDE_POSITION`. */
export function parseGuidePosition(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+\-\u2212]?\d+(?:[.,]\d{1,3})?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  if (value === null || Math.abs(value) > MAX_GUIDE_POSITION) return null;
  return value;
}

function NewGuideDialog({ titleId, close }: DialogComponentProps) {
  const [axis, setAxis] = useState<Guide['axis']>(lastAxis);
  const [text, setText] = useState(() =>
    formatValue(lastPosition, Number.isInteger(lastPosition) ? 0 : 3, false),
  );
  const orientationId = useId();
  const fieldId = useId();
  const errorId = useId();
  const position = parseGuidePosition(text);
  const valid = position !== null;

  const apply = () => {
    if (position === null) return;
    lastAxis = axis;
    lastPosition = position;
    close();
    if (createGuide(axis, position) !== null) showGuides();
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          New Guide
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label" id={orientationId}>
            Orientation
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={orientationId}
          >
            {ORIENTATIONS.map((option) => (
              <Button
                key={option.axis}
                latched={axis === option.axis}
                data-testid={`new-guide-${option.label.toLowerCase()}`}
                onClick={() => setAxis(option.axis)}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <label className="dialog-form__label" htmlFor={fieldId}>
            Position
          </label>
          <div className="dialog-form__control">
            <span
              className="dialog-field"
              style={{ width: 96 }}
              data-invalid={valid ? undefined : ''}
            >
              <input
                id={fieldId}
                className="dialog-field__input dialog-field__input--number"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!valid}
                aria-describedby={valid ? undefined : errorId}
                data-autofocus=""
                data-testid="new-guide-position"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <span className="dialog-field__unit" aria-hidden="true">
                {'\u2009PX'}
              </span>
            </span>
          </div>
          {valid ? null : (
            <div className="dialog-form__note" id={errorId} role="alert">
              <p className="dialog__message dialog__message--error">
                {`INVALID VALUE // PX, \u2212${MAX_GUIDE_POSITION}\u2013${MAX_GUIDE_POSITION}`}
              </p>
            </div>
          )}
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
  id: NEW_GUIDE_DIALOG_ID,
  component: NewGuideDialog,
};
