// Select > Modify > Expand… / Contract… / Smooth… / Feather… / Border…: one pixel amount, then
// `modifySelection(kind, amount)` (one undoable step). Opened with `openDialog(id, { kind })`.
//
// The field keeps the typed text as-is (like the New Document size fields) so an out-of-range
// value is shown and rejected instead of silently clamped, and Enter in the field applies the
// dialog's primary action. The last accepted amount per kind is remembered for the session.

import { useId, useState, type KeyboardEvent } from 'react';
import {
  MODIFY_SPECS,
  modifySelection,
  type ModifyKind,
  type ModifySpec,
} from '../../state/actions/selection';
import { Button } from '../ui/Button';
import { formatValue, parseValue } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const SELECT_MODIFY_DIALOG_ID = 'select-modify';

const lastAmount: Record<ModifyKind, number> = {
  expand: 1,
  contract: 1,
  smooth: 2,
  feather: 2,
  border: 2,
};

const FIELD_LABELS: Record<ModifyKind, string> = {
  expand: 'Expand By',
  contract: 'Contract By',
  smooth: 'Sample Radius',
  feather: 'Feather Radius',
  border: 'Width',
};

function isModifyKind(value: unknown): value is ModifyKind {
  return typeof value === 'string' && Object.hasOwn(MODIFY_SPECS, value);
}

/** The typed amount when it is a number in the kind's range with the accepted decimals. */
export function parseModifyAmount(text: string, spec: ModifySpec): number | null {
  const trimmed = text.trim();
  if (!/^[+]?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  if (value === null || value < spec.min || value > spec.max) return null;
  const scale = 10 ** spec.decimals;
  return Math.abs(value * scale - Math.round(value * scale)) < 1e-9 ? value : null;
}

function rangeText(spec: ModifySpec): string {
  const kind = spec.decimals === 0 ? 'WHOLE PX' : 'PX';
  return `${kind}, ${spec.min}\u2013${spec.max}`;
}

function SelectModifyDialog({ props, titleId, close }: DialogComponentProps) {
  const kind: ModifyKind = isModifyKind(props.kind) ? props.kind : 'expand';
  const spec = MODIFY_SPECS[kind];
  const [text, setText] = useState(() => formatValue(lastAmount[kind], spec.decimals, false));
  const fieldId = useId();
  const errorId = useId();
  const amount = parseModifyAmount(text, spec);
  const valid = amount !== null;
  const fieldLabel = FIELD_LABELS[kind];

  const apply = () => {
    if (amount === null) return;
    lastAmount[kind] = amount;
    close();
    modifySelection(kind, amount);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = parseValue(text);
    if (current === null) return;
    const step = (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
    const next = Math.min(spec.max, Math.max(spec.min, Math.round(current) + step));
    setText(String(next));
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          {`${spec.label} Selection`}
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <label className="dialog-form__label" htmlFor={fieldId}>
            {fieldLabel}
          </label>
          <div className="dialog-form__control">
            <span
              className="dialog-field"
              style={{ width: 80 }}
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
                data-testid="select-modify-amount"
                value={text}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={onKeyDown}
              />
              <span className="dialog-field__unit" aria-hidden="true">
                {'\u2009PX'}
              </span>
            </span>
          </div>
          {valid ? null : (
            <div className="dialog-form__note" id={errorId} role="alert">
              <p className="dialog__message dialog__message--error">
                {`INVALID VALUE // ${rangeText(spec)}`}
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
  id: SELECT_MODIFY_DIALOG_ID,
  component: SelectModifyDialog,
};
