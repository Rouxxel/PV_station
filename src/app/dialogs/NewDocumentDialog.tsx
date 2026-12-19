// File > New: name, size, PPI and background for a new document.

import { useId, useState, type KeyboardEvent } from 'react';
import { DEFAULT_PPI, MAX_DOCUMENT_SIZE, MIN_DOCUMENT_SIZE } from '../../core/document/ops';
import { newDocument, type DocumentBackground } from '../../state/actions/documents';
import { getAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { NumericField, parseValue } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const NEW_DOCUMENT_DIALOG_ID = 'new-document';

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
const MAX_PPI = 9999;
/** Above this many pixels on a side the document is allowed but flagged as slow. */
export const LARGE_DOCUMENT_SIDE = 8192;

const BACKGROUNDS: readonly { value: DocumentBackground; label: string }[] = [
  { value: 'white', label: 'White' },
  { value: 'black', label: 'Black' },
  { value: 'transparent', label: 'Transparent' },
];

/** The next free `Untitled-N`, matching the name `newDocument` picks when none is given. */
function defaultName(): string {
  let highest = 0;
  for (const entry of Object.values(getAppStore().getState().documents)) {
    const match = /^Untitled-(\d+)$/.exec(entry.doc.name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Untitled-${highest + 1}`;
}

/** A typed side length, or null when it is not a whole number of pixels in range. */
export function parseDocumentSize(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+]?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  return value !== null &&
    Number.isInteger(value) &&
    value >= MIN_DOCUMENT_SIZE &&
    value <= MAX_DOCUMENT_SIZE
    ? value
    : null;
}

interface SizeFieldProps {
  label: string;
  value: string;
  invalid: boolean;
  errorId: string;
  onChange(text: string): void;
}

/**
 * Recessed pixel field that keeps the typed text as-is (unlike NumericField, which clamps and
 * rounds), so out-of-range and fractional sizes can be shown and rejected. Arrows step ±1,
 * Shift ±10, from the last valid value.
 */
function SizeField({ label, value, invalid, errorId, onChange }: SizeFieldProps) {
  const id = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = parseValue(value);
    if (current === null) return;
    const step = (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
    const next = Math.min(
      MAX_DOCUMENT_SIZE,
      Math.max(MIN_DOCUMENT_SIZE, Math.round(current) + step),
    );
    onChange(String(next));
  };
  return (
    <>
      <label className="dialog-form__label" htmlFor={id}>
        {label}
      </label>
      <div className="dialog-form__control">
        <span
          className="dialog-field"
          style={{ width: 80 }}
          data-invalid={invalid ? '' : undefined}
        >
          <input
            id={id}
            className="dialog-field__input dialog-field__input--number"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <span className="dialog-field__unit" aria-hidden="true">
            {'\u2009PX'}
          </span>
        </span>
      </div>
    </>
  );
}

function NewDocumentDialog({ titleId, close }: DialogComponentProps) {
  const [placeholder] = useState(defaultName);
  const [name, setName] = useState(placeholder);
  const [widthText, setWidthText] = useState(String(DEFAULT_WIDTH));
  const [heightText, setHeightText] = useState(String(DEFAULT_HEIGHT));
  const [ppi, setPpi] = useState(DEFAULT_PPI);
  const [background, setBackground] = useState<DocumentBackground>('white');
  const nameId = useId();
  const errorId = useId();
  const warningId = useId();

  const width = parseDocumentSize(widthText);
  const height = parseDocumentSize(heightText);
  const range = `WHOLE PX, ${MIN_DOCUMENT_SIZE}\u2013${MAX_DOCUMENT_SIZE}`;
  const errors = [
    width === null ? `INVALID WIDTH // ${range}` : null,
    height === null ? `INVALID HEIGHT // ${range}` : null,
  ].filter((error): error is string => error !== null);
  const valid = width !== null && height !== null;
  const large = valid && Math.max(width, height) > LARGE_DOCUMENT_SIDE;

  const create = () => {
    if (width === null || height === null) return;
    const trimmed = name.trim();
    close();
    newDocument({
      width,
      height,
      ppi,
      background,
      ...(trimmed === '' ? {} : { name: trimmed }),
    });
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          New Document
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <label className="dialog-form__label" htmlFor={nameId}>
            Name
          </label>
          <div className="dialog-form__control">
            <span className="dialog-field" style={{ width: 280 }}>
              <input
                id={nameId}
                className="dialog-field__input"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={placeholder}
                value={name}
                data-autofocus=""
                onChange={(event) => setName(event.target.value)}
              />
            </span>
          </div>
          <SizeField
            label="Width"
            value={widthText}
            invalid={width === null}
            errorId={errorId}
            onChange={setWidthText}
          />
          <SizeField
            label="Height"
            value={heightText}
            invalid={height === null}
            errorId={errorId}
            onChange={setHeightText}
          />
          {errors.length > 0 ? (
            <div className="dialog-form__note" id={errorId} role="alert">
              {errors.map((error) => (
                <p key={error} className="dialog__message dialog__message--error">
                  {error}
                </p>
              ))}
            </div>
          ) : null}
          {large ? (
            <p
              className="dialog-form__note dialog__message dialog__message--warning"
              id={warningId}
              role="status"
            >
              LARGE DOCUMENT, MAY BE SLOW
            </p>
          ) : null}
          <span className="dialog-form__label">PPI</span>
          <div className="dialog-form__control">
            <NumericField
              label="PPI"
              hideLabel
              value={ppi}
              min={1}
              max={MAX_PPI}
              defaultValue={DEFAULT_PPI}
              width={80}
              onChange={setPpi}
            />
          </div>
          <span className="dialog-form__label" id={`${nameId}-bg`}>
            Background
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={`${nameId}-bg`}
          >
            {BACKGROUNDS.map((option) => (
              <Button
                key={option.value}
                latched={background === option.value}
                onClick={() => setBackground(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button onClick={() => close()}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!valid}
            aria-describedby={large ? warningId : undefined}
            data-dialog-primary=""
            onClick={create}
          >
            Create
          </Button>
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: NEW_DOCUMENT_DIALOG_ID,
  component: NewDocumentDialog,
  width: 440,
};
