// Image > Canvas Size… (Ctrl+Alt+C): absolute or relative width/height, a 9-point anchor and
// the canvas extension colour, then `resizeCanvas` as one undoable step. Absolute fields are the
// target size; with Relative on they are signed deltas added to the current size. Invalid results
// are shown and rejected inline instead of being clamped.

import { useId, useState } from 'react';
import { parseHex } from '../../core/color/convert';
import {
  CANVAS_ANCHORS,
  type CanvasAnchor,
  type CanvasExtension,
} from '../../core/document/imageOps';
import { MAX_DOCUMENT_SIZE, MIN_DOCUMENT_SIZE, isValidDocumentSize } from '../../core/document/ops';
import { resizeCanvas } from '../../state/actions/imageOps';
import { getAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { parseValue } from '../ui/NumericField';
import { Switch } from '../ui/Switch';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';
import { DialogSelect, type SelectChoices } from './FillDialog';
import { activeDocument, refitView, SizeTextField } from './ImageSizeDialog';

export const CANVAS_SIZE_DIALOG_ID = 'canvas-size';

export type CanvasExtensionChoice = 'transparent' | 'foreground' | 'background' | 'white' | 'black';

const EXTENSION_CHOICES: SelectChoices<CanvasExtensionChoice> = [
  { value: 'transparent', label: 'Transparent' },
  { value: 'foreground', label: 'Foreground Colour' },
  { value: 'background', label: 'Background Colour' },
  { value: 'white', label: 'White' },
  { value: 'black', label: 'Black' },
];

const ANCHOR_LABELS: Record<CanvasAnchor, string> = {
  'top-left': 'top left',
  top: 'top',
  'top-right': 'top right',
  left: 'left',
  center: 'centre',
  right: 'right',
  'bottom-left': 'bottom left',
  bottom: 'bottom',
  'bottom-right': 'bottom right',
};

type Side = 'width' | 'height';
type SideText = Record<Side, string>;

let lastOptions: {
  relative: boolean;
  anchor: CanvasAnchor;
  extension: CanvasExtensionChoice;
} = {
  relative: false,
  anchor: 'center',
  extension: 'transparent',
};

/**
 * The target size a typed side gives: absolute as typed, or `current + value` with Relative on.
 * Null unless the result is a whole pixel size in the document range.
 */
export function canvasSideFromText(
  text: string,
  relative: boolean,
  current: number,
): number | null {
  const trimmed = text.trim();
  if (!/^[+\-−]?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const value = parseValue(trimmed);
  if (value === null || !Number.isInteger(value)) return null;
  const target = relative ? current + value : value;
  return isValidDocumentSize(target) ? target : null;
}

/** Resolves a palette choice against the current foreground/background colours. */
export function resolveCanvasExtension(
  choice: CanvasExtensionChoice,
  colors: { fg: string; bg: string },
): CanvasExtension {
  if (choice === 'transparent') return 'transparent';
  if (choice === 'white') return { r: 255, g: 255, b: 255 };
  if (choice === 'black') return { r: 0, g: 0, b: 0 };
  const hex = choice === 'foreground' ? colors.fg : colors.bg;
  return (
    parseHex(hex) ?? (choice === 'foreground' ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 })
  );
}

/** Positioned dot inside a square proxy: the selected grid cell is the anchor. */
function AnchorGlyph({ anchor }: { anchor: CanvasAnchor }) {
  const index = CANVAS_ANCHORS.indexOf(anchor);
  const column = (index % 3) + 1;
  const row = Math.floor(index / 3) + 1;
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'grid',
        width: 15,
        height: 15,
        gridTemplateColumns: 'repeat(3, 1fr)',
        gridTemplateRows: 'repeat(3, 1fr)',
        border: '1px solid currentColor',
      }}
    >
      <span
        style={{
          gridColumn: column,
          gridRow: row,
          width: 3,
          height: 3,
          alignSelf: 'center',
          justifySelf: 'center',
          background: 'currentColor',
        }}
      />
    </span>
  );
}

function CanvasSizeDialog({ titleId, close }: DialogComponentProps) {
  const [doc] = useState(activeDocument);
  const oldW = doc?.width ?? 1;
  const oldH = doc?.height ?? 1;
  const [relative, setRelative] = useState(lastOptions.relative);
  const [absoluteText, setAbsoluteText] = useState<SideText>({
    width: String(oldW),
    height: String(oldH),
  });
  const [relativeText, setRelativeText] = useState<SideText>({ width: '0', height: '0' });
  const [anchor, setAnchor] = useState<CanvasAnchor>(lastOptions.anchor);
  const [extension, setExtension] = useState<CanvasExtensionChoice>(lastOptions.extension);
  const errorId = useId();
  const anchorId = useId();

  const widthText = relative ? relativeText.width : absoluteText.width;
  const heightText = relative ? relativeText.height : absoluteText.height;
  const width = canvasSideFromText(widthText, relative, oldW);
  const height = canvasSideFromText(heightText, relative, oldH);
  const range = `RESULT WHOLE PX, ${MIN_DOCUMENT_SIZE}–${MAX_DOCUMENT_SIZE}`;
  const errors = [
    width === null ? `INVALID WIDTH // ${range}` : null,
    height === null ? `INVALID HEIGHT // ${range}` : null,
  ].filter((error): error is string => error !== null);
  const valid = doc !== null && width !== null && height !== null;

  const changeSide = (side: Side, text: string) => {
    if (relative) {
      setRelativeText((current) =>
        side === 'width' ? { ...current, width: text } : { ...current, height: text },
      );
    } else {
      setAbsoluteText((current) =>
        side === 'width' ? { ...current, width: text } : { ...current, height: text },
      );
    }
  };

  const step = (side: Side, delta: number) => {
    const text = side === 'width' ? widthText : heightText;
    const value = parseValue(text);
    if (value === null || !Number.isInteger(value)) return;
    const current = side === 'width' ? oldW : oldH;
    const min = relative ? MIN_DOCUMENT_SIZE - current : MIN_DOCUMENT_SIZE;
    const max = relative ? MAX_DOCUMENT_SIZE - current : MAX_DOCUMENT_SIZE;
    const next = Math.min(max, Math.max(min, value + delta));
    changeSide(side, String(next));
  };

  const apply = async () => {
    if (!valid || width === null || height === null) return;
    lastOptions = { relative, anchor, extension };
    const extensionColor = resolveCanvasExtension(extension, getAppStore().getState().colors);
    close();
    const done = await resizeCanvas({ width, height, anchor, extension: extensionColor });
    if (done) refitView(doc.id);
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Canvas Size
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label">Current</span>
          <div className="dialog-form__control">
            <span className="dialog__message" data-testid="canvas-size-current">
              {`${oldW} × ${oldH} PX`}
            </span>
          </div>
          <span className="dialog-form__label" aria-hidden="true" />
          <div className="dialog-form__control">
            <Switch
              label="Relative"
              checked={relative}
              onCheckedChange={setRelative}
              data-testid="canvas-size-relative"
            />
          </div>
          <SizeTextField
            label="Width"
            value={widthText}
            unit="PX"
            invalid={width === null}
            errorId={errorId}
            autoFocus
            data-testid="canvas-size-width"
            onChange={(text) => changeSide('width', text)}
            onStep={(delta) => step('width', delta)}
          />
          <SizeTextField
            label="Height"
            value={heightText}
            unit="PX"
            invalid={height === null}
            errorId={errorId}
            data-testid="canvas-size-height"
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
          {relative ? (
            <p className="dialog-form__note dialog__message" role="status">
              VALUES ARE ADDED TO THE CURRENT SIZE
            </p>
          ) : null}
          <span className="dialog-form__label" id={anchorId}>
            Anchor
          </span>
          <div className="dialog-form__control">
            <div
              role="group"
              aria-labelledby={anchorId}
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 28px)',
                gap: 'var(--sp-1)',
              }}
            >
              {CANVAS_ANCHORS.map((option) => (
                <Button
                  key={option}
                  variant="icon"
                  latched={anchor === option}
                  aria-label={`Anchor ${ANCHOR_LABELS[option]}`}
                  data-testid={`canvas-anchor-${option}`}
                  onClick={() => setAnchor(option)}
                >
                  <AnchorGlyph anchor={option} />
                </Button>
              ))}
            </div>
          </div>
          <span className="dialog-form__label">Extension</span>
          <div className="dialog-form__control">
            <DialogSelect<CanvasExtensionChoice>
              label="Canvas extension colour"
              value={extension}
              choices={EXTENSION_CHOICES}
              onChange={setExtension}
              data-testid="canvas-size-extension"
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
  id: CANVAS_SIZE_DIALOG_ID,
  component: CanvasSizeDialog,
  width: 440,
};
