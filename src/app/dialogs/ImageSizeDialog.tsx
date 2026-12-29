// Image > Image Size… (Ctrl+Alt+I): width/height in px or %, constrain proportions, resample
// on/off with the method (Nearest Neighbour / Bilinear / Bicubic) and the PPI. With Resample
// off only the PPI changes (pixels are kept), so the size fields are locked to the current size.
// Invalid sizes are shown and rejected inline (whole px, 1–16384 after the % conversion).
//
// Also exports `SizeTextField`, the raw text field shared with the Canvas Size dialog.

import { useId, useState, type KeyboardEvent } from 'react';
import { MAX_DOCUMENT_SIZE, MIN_DOCUMENT_SIZE, isValidDocumentSize } from '../../core/document/ops';
import type { Document } from '../../core/document/types';
import type { ResampleMethod } from '../../core/geometry/resample';
import { resizeImage } from '../../state/actions/imageOps';
import { getAppStore } from '../../state/store';
import { fitViewport, getViewport, setViewport } from '../canvas/viewportState';
import { Button } from '../ui/Button';
import { NumericField, parseValue } from '../ui/NumericField';
import { Switch } from '../ui/Switch';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';
import { DialogSelect, type SelectChoices } from './FillDialog';

export const IMAGE_SIZE_DIALOG_ID = 'image-size';

const MAX_PPI = 9999;

export type SizeUnit = 'px' | 'percent';

const METHOD_CHOICES: SelectChoices<ResampleMethod> = [
  { value: 'nearest', label: 'Nearest Neighbour' },
  { value: 'bilinear', label: 'Bilinear' },
  { value: 'bicubic', label: 'Bicubic' },
];

/** The active document, read once when a size dialog opens. */
export function activeDocument(): Document | null {
  const { activeDocumentId, documents } = getAppStore().getState();
  return activeDocumentId === null ? null : (documents[activeDocumentId]?.doc ?? null);
}

/** Refits the view of document `id` after its size changed (as the Crop tool does). */
export function refitView(id: string): void {
  const doc = getAppStore().getState().documents[id]?.doc;
  const viewport = getViewport(id);
  if (doc && viewport) setViewport(id, fitViewport(viewport, doc));
}

/**
 * Pixel size a typed value gives for a side that is `current` px now: whole px as typed, or a
 * positive percentage of `current` (rounded). Null when the text is not a valid number or the
 * result is outside 1..16384.
 */
export function sizeFromText(text: string, unit: SizeUnit, current: number): number | null {
  const trimmed = text.trim();
  if (!/^[+]?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  if (value === null) return null;
  const px = unit === 'px' ? value : Math.round((current * value) / 100);
  return isValidDocumentSize(px) ? px : null;
}

/** Text for `px` in `unit` (percentages with up to 2 decimals). */
export function sizeText(px: number, unit: SizeUnit, current: number): string {
  if (unit === 'px') return String(px);
  return String(Math.round((px / current) * 10000) / 100);
}

interface SizeTextFieldProps {
  label: string;
  value: string;
  unit: string;
  invalid: boolean;
  errorId: string;
  disabled?: boolean;
  autoFocus?: boolean;
  'data-testid'?: string;
  onChange(text: string): void;
  /** Arrow-key step from the typed value (default ±1, Shift ±10). */
  onStep?(delta: number): void;
}

/**
 * Recessed numeric text field that keeps the typed text as-is (NumericField clamps), so
 * invalid values can be shown and rejected.
 */
export function SizeTextField({
  label,
  value,
  unit,
  invalid,
  errorId,
  disabled = false,
  autoFocus = false,
  'data-testid': testId,
  onChange,
  onStep,
}: SizeTextFieldProps) {
  const id = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    onStep?.((event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1));
  };
  return (
    <>
      <label className="dialog-form__label" htmlFor={id}>
        {label}
      </label>
      <div className="dialog-form__control">
        <span
          className="dialog-field"
          style={{ width: 96, opacity: disabled ? 0.5 : undefined }}
          data-invalid={invalid && !disabled ? '' : undefined}
        >
          <input
            id={id}
            className="dialog-field__input dialog-field__input--number"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={invalid && !disabled}
            aria-describedby={invalid && !disabled ? errorId : undefined}
            data-autofocus={autoFocus ? '' : undefined}
            data-testid={testId}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <span className="dialog-field__unit" aria-hidden="true">
            {`\u2009${unit}`}
          </span>
        </span>
      </div>
    </>
  );
}

let lastOptions: { constrain: boolean; resample: boolean; method: ResampleMethod } = {
  constrain: true,
  resample: true,
  method: 'bicubic',
};

function ImageSizeDialog({ titleId, close }: DialogComponentProps) {
  const [doc] = useState(activeDocument);
  const oldW = doc?.width ?? 1;
  const oldH = doc?.height ?? 1;
  const [unit, setUnit] = useState<SizeUnit>('px');
  const [widthText, setWidthText] = useState(String(oldW));
  const [heightText, setHeightText] = useState(String(oldH));
  const [constrain, setConstrain] = useState(lastOptions.constrain);
  const [resample, setResample] = useState(lastOptions.resample);
  const [method, setMethod] = useState<ResampleMethod>(lastOptions.method);
  const [ppi, setPpi] = useState(doc?.ppi ?? 72);
  const errorId = useId();
  const unitId = useId();

  const width = resample ? sizeFromText(widthText, unit, oldW) : oldW;
  const height = resample ? sizeFromText(heightText, unit, oldH) : oldH;
  const range = `WHOLE PX, ${MIN_DOCUMENT_SIZE}\u2013${MAX_DOCUMENT_SIZE}`;
  const errors = [
    width === null ? `INVALID WIDTH // ${range}` : null,
    height === null ? `INVALID HEIGHT // ${range}` : null,
  ].filter((error): error is string => error !== null);
  const valid = doc !== null && width !== null && height !== null;
  const unitLabel = unit === 'px' ? 'PX' : '%';

  /** Linked update: the other side follows the same scale (rounded to whole px). */
  const changeSide = (side: 'width' | 'height', text: string) => {
    const [setOwn, setOther] =
      side === 'width' ? [setWidthText, setHeightText] : [setHeightText, setWidthText];
    setOwn(text);
    if (!constrain) return;
    const [own, other] = side === 'width' ? [oldW, oldH] : [oldH, oldW];
    const trimmed = text.trim();
    const value = /^[+]?\d+(?:[.,]\d+)?$/.test(trimmed) ? parseValue(trimmed) : null;
    if (value === null || value <= 0) return;
    if (unit === 'percent') setOther(text);
    else setOther(String(Math.max(1, Math.round((value * other) / own))));
  };

  const step = (side: 'width' | 'height', delta: number) => {
    const text = side === 'width' ? widthText : heightText;
    const value = parseValue(text);
    if (value === null) return;
    const next = unit === 'px' ? Math.round(value) + delta : Math.round(value + delta);
    const max = unit === 'px' ? MAX_DOCUMENT_SIZE : 100000;
    changeSide(side, String(Math.min(max, Math.max(1, next))));
  };

  const changeUnit = (next: SizeUnit) => {
    if (next === unit) return;
    const w = sizeFromText(widthText, unit, oldW) ?? oldW;
    const h = sizeFromText(heightText, unit, oldH) ?? oldH;
    setWidthText(sizeText(w, next, oldW));
    setHeightText(sizeText(h, next, oldH));
    setUnit(next);
  };

  const changeResample = (on: boolean) => {
    setResample(on);
    if (!on) {
      // Pixels are kept: the size fields show (and stay at) the current size.
      setWidthText(sizeText(oldW, unit, oldW));
      setHeightText(sizeText(oldH, unit, oldH));
    }
  };

  const apply = async () => {
    if (!valid || width === null || height === null) return;
    lastOptions = { constrain, resample, method };
    close();
    const done = await resizeImage({ width, height, ppi, resample, method });
    if (done && (width !== oldW || height !== oldH)) refitView(doc.id);
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Image Size
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label">Current</span>
          <div className="dialog-form__control">
            <span className="dialog__message" data-testid="image-size-current">
              {`${oldW} \u00d7 ${oldH} PX`}
            </span>
          </div>
          <span className="dialog-form__label" id={unitId}>
            Units
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={unitId}
          >
            <Button latched={unit === 'px'} disabled={!resample} onClick={() => changeUnit('px')}>
              Pixels
            </Button>
            <Button
              latched={unit === 'percent'}
              disabled={!resample}
              onClick={() => changeUnit('percent')}
            >
              Percent
            </Button>
          </div>
          <SizeTextField
            label="Width"
            value={widthText}
            unit={unitLabel}
            invalid={width === null}
            errorId={errorId}
            disabled={!resample}
            autoFocus
            data-testid="image-size-width"
            onChange={(text) => changeSide('width', text)}
            onStep={(delta) => step('width', delta)}
          />
          <SizeTextField
            label="Height"
            value={heightText}
            unit={unitLabel}
            invalid={height === null}
            errorId={errorId}
            disabled={!resample}
            data-testid="image-size-height"
            onChange={(text) => changeSide('height', text)}
            onStep={(delta) => step('height', delta)}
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
          <span className="dialog-form__label" aria-hidden="true" />
          <div className="dialog-form__control">
            <Switch
              label="Constrain Proportions"
              checked={constrain}
              disabled={!resample}
              onCheckedChange={setConstrain}
            />
          </div>
          <span className="dialog-form__label">PPI</span>
          <div className="dialog-form__control">
            <NumericField
              label="PPI"
              hideLabel
              value={ppi}
              min={1}
              max={MAX_PPI}
              width={80}
              onChange={setPpi}
              data-testid="image-size-ppi"
            />
          </div>
          <span className="dialog-form__label" aria-hidden="true" />
          <div className="dialog-form__control">
            <Switch label="Resample" checked={resample} onCheckedChange={changeResample} />
          </div>
          {resample ? (
            <>
              <span className="dialog-form__label">Method</span>
              <div className="dialog-form__control">
                <DialogSelect<ResampleMethod>
                  label="Resample method"
                  value={method}
                  choices={METHOD_CHOICES}
                  onChange={setMethod}
                  data-testid="image-size-method"
                />
              </div>
            </>
          ) : (
            <p className="dialog-form__note dialog__message" role="status">
              PIXELS KEPT // ONLY THE PPI CHANGES
            </p>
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
  id: IMAGE_SIZE_DIALOG_ID,
  component: ImageSizeDialog,
  width: 440,
};
