// Edit > Stroke…: width (1–250 px), colour (default foreground), location Inside / Centre /
// Outside, opacity and blend mode, then `strokeSelection` (one undoable `Stroke` step). The menu
// item is enabled only with a selection. The width field keeps the typed text so an
// out-of-range value is shown and rejected; the last confirmed options are remembered.

import { useId, useState } from 'react';
import type { BlendMode } from '../../core/document/types';
import { MAX_STROKE_WIDTH, MIN_STROKE_WIDTH } from '../../core/fill/fillReference';
import { strokeSelection, type StrokeLocation } from '../../state/actions/fill';
import { getAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { NumericField } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';
import { BLEND_CHOICES, DialogSelect, HexColorField, normalizedHex } from './FillDialog';

export const STROKE_DIALOG_ID = 'stroke';

const LOCATIONS: readonly { value: StrokeLocation; label: string }[] = [
  { value: 'inside', label: 'Inside' },
  { value: 'center', label: 'Centre' },
  { value: 'outside', label: 'Outside' },
];

/** The typed width when it is a whole number of px in 1–250, else null. */
export function parseStrokeWidth(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+]?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= MIN_STROKE_WIDTH && value <= MAX_STROKE_WIDTH ? value : null;
}

let lastStroke: {
  width: number;
  location: StrokeLocation;
  opacity: number;
  blendMode: BlendMode;
} = { width: 1, location: 'center', opacity: 100, blendMode: 'normal' };

function StrokeDialog({ titleId, close }: DialogComponentProps) {
  const [widthText, setWidthText] = useState(String(lastStroke.width));
  const [colorText, setColorText] = useState(() => getAppStore().getState().colors.fg);
  const [location, setLocation] = useState<StrokeLocation>(lastStroke.location);
  const [opacity, setOpacity] = useState(lastStroke.opacity);
  const [blendMode, setBlendMode] = useState<BlendMode>(lastStroke.blendMode);
  const widthId = useId();
  const widthErrorId = useId();
  const colorId = useId();
  const colorErrorId = useId();
  const locationLabelId = useId();
  const width = parseStrokeWidth(widthText);
  const color = normalizedHex(colorText);
  const valid = width !== null && color !== null;

  const apply = () => {
    if (width === null || color === null) return;
    lastStroke = { width, location, opacity, blendMode };
    close();
    void strokeSelection({ width, location, color, opacity: opacity / 100, blendMode });
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Stroke
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <label className="dialog-form__label" htmlFor={widthId}>
            Width
          </label>
          <div className="dialog-form__control">
            <span
              className="dialog-field"
              style={{ width: 80 }}
              data-invalid={width === null ? '' : undefined}
            >
              <input
                id={widthId}
                className="dialog-field__input dialog-field__input--number"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={width === null}
                aria-describedby={width === null ? widthErrorId : undefined}
                data-autofocus=""
                data-testid="stroke-width"
                value={widthText}
                onChange={(event) => setWidthText(event.target.value)}
              />
              <span className="dialog-field__unit" aria-hidden="true">
                {'\u2009PX'}
              </span>
            </span>
          </div>
          {width === null ? (
            <div className="dialog-form__note" id={widthErrorId} role="alert">
              <p className="dialog__message dialog__message--error">
                {`INVALID VALUE // WHOLE PX, ${MIN_STROKE_WIDTH}\u2013${MAX_STROKE_WIDTH}`}
              </p>
            </div>
          ) : null}
          <label className="dialog-form__label" htmlFor={colorId}>
            Colour
          </label>
          <div className="dialog-form__control">
            <HexColorField
              id={colorId}
              value={colorText}
              onChange={setColorText}
              invalidId={colorErrorId}
              data-testid="stroke-color"
            />
          </div>
          {color === null ? (
            <div className="dialog-form__note" id={colorErrorId} role="alert">
              <p className="dialog__message dialog__message--error">INVALID COLOUR // #RRGGBB</p>
            </div>
          ) : null}
          <span className="dialog-form__label" id={locationLabelId}>
            Location
          </span>
          <div
            className="dialog-form__control dialog-segmented"
            role="group"
            aria-labelledby={locationLabelId}
          >
            {LOCATIONS.map((option) => (
              <Button
                key={option.value}
                latched={location === option.value}
                data-testid={`stroke-location-${option.value}`}
                onClick={() => setLocation(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <span className="dialog-form__label">Opacity</span>
          <div className="dialog-form__control">
            <NumericField
              label="Opacity"
              hideLabel
              value={opacity}
              min={0}
              max={100}
              unit="%"
              width={64}
              onChange={setOpacity}
              data-testid="stroke-opacity"
            />
          </div>
          <span className="dialog-form__label">Mode</span>
          <div className="dialog-form__control">
            <DialogSelect<BlendMode>
              label="Blend mode"
              value={blendMode}
              choices={BLEND_CHOICES}
              onChange={setBlendMode}
              data-testid="stroke-blend"
            />
          </div>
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
  id: STROKE_DIALOG_ID,
  component: StrokeDialog,
};
