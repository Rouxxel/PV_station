// File > New: custom photo documents and video canvas presets.

import { useId, useState, type KeyboardEvent } from 'react';
import {
  DEFAULT_PPI,
  isValidDocumentSize,
  MAX_DOCUMENT_SIZE,
  MIN_DOCUMENT_SIZE,
} from '../../core/document/ops';
import {
  DEFAULT_VIDEO_PRESET,
  VIDEO_FRAME_RATE,
  VIDEO_PRESETS,
  type VideoPreset,
} from '../../core/video/presets';
import {
  newDocument,
  newVideoDocument,
  nextUntitledName,
  type DocumentBackground,
} from '../../state/actions/documents';
import { Button } from '../ui/Button';
import { NumericField, parseValue } from '../ui/NumericField';
import { setWorkspaceMode, workspaceLabels, type WorkspaceMode } from '../video/WorkspaceSwitch';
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

/** A typed side length, or null when it is not a whole number of pixels in range. */
export function parseDocumentSize(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+]?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  return value !== null && isValidDocumentSize(value) ? value : null;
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
  const [placeholder] = useState(() => nextUntitledName());
  const [name, setName] = useState(placeholder);
  const [startIn, setStartIn] = useState<WorkspaceMode>('photo');
  const [preset, setPreset] = useState<VideoPreset>(DEFAULT_VIDEO_PRESET);
  const [widthText, setWidthText] = useState(String(DEFAULT_WIDTH));
  const [heightText, setHeightText] = useState(String(DEFAULT_HEIGHT));
  const [ppi, setPpi] = useState(DEFAULT_PPI);
  const [background, setBackground] = useState<DocumentBackground>('white');
  const nameId = useId();
  const startInId = useId();
  const presetId = useId();
  const errorId = useId();
  const warningId = useId();

  const width = parseDocumentSize(widthText);
  const height = parseDocumentSize(heightText);
  const range = `WHOLE PX, ${MIN_DOCUMENT_SIZE}\u2013${MAX_DOCUMENT_SIZE}`;
  const errors = [
    width === null ? `INVALID WIDTH // ${range}` : null,
    height === null ? `INVALID HEIGHT // ${range}` : null,
  ].filter((error): error is string => error !== null);
  const validPhotoSize = width !== null && height !== null;
  const large =
    startIn === 'photo' && validPhotoSize && Math.max(width, height) > LARGE_DOCUMENT_SIDE;

  const create = () => {
    const trimmed = name.trim();
    if (startIn === 'video') {
      close();
      newVideoDocument(preset, trimmed === '' ? undefined : trimmed);
      setWorkspaceMode('video');
      return;
    }

    if (width === null || height === null) return;
    close();
    newDocument({
      width,
      height,
      ppi,
      background,
      ...(trimmed === '' ? {} : { name: trimmed }),
    });
    setWorkspaceMode('photo');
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
          <span className="dialog-form__label" id={startInId}>
            Start in
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={startInId}
          >
            {(['photo', 'video'] as const).map((option) => (
              <Button key={option} latched={startIn === option} onClick={() => setStartIn(option)}>
                {workspaceLabels[option]}
              </Button>
            ))}
          </div>
          {startIn === 'photo' ? (
            <>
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
            </>
          ) : (
            <>
              <span className="dialog-form__label" id={presetId}>
                Preset
              </span>
              <div
                className="dialog-form__control"
                role="group"
                aria-labelledby={presetId}
                style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}
              >
                {VIDEO_PRESETS.map((option) => (
                  <Button
                    key={option.width + 'x' + option.height}
                    latched={preset === option}
                    onClick={() => setPreset(option)}
                  >
                    {option.width} × {option.height} ({option.aspectRatio})
                  </Button>
                ))}
              </div>
              <span className="dialog-form__label">Frame rate</span>
              <span className="dialog-form__control dialog-form__label">
                {VIDEO_FRAME_RATE} fps
              </span>
            </>
          )}
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button onClick={() => close()}>Cancel</Button>
          <Button
            variant="primary"
            disabled={startIn === 'photo' && !validPhotoSize}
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
