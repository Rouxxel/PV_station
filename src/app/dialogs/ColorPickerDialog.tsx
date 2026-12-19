// Colour picker (PRD §2.5): opened by clicking the foreground or background swatch. A
// saturation/brightness field and a hue strip (canvases), hex, R/G/B and H/S/B fields kept in
// sync, and the new colour over the previous one. OK sets the swatch, Cancel/Esc leaves it.
// The picker is a colour-critical zone (AESTHETICS.md §2.4): flat neutral greys, no texture.

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  clampHsb,
  formatHex,
  hsbToRgb,
  parseHex,
  rgbToHsb,
  roundHsb,
  type Hsb,
  type Rgb,
} from '../../core/color/convert';
import { setBackground, setForeground } from '../../state/actions/colors';
import { openDialog } from '../../state/actions/ui';
import { getAppStore, type AppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { NumericField } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';
import './colorPicker.css';

export const COLOR_PICKER_DIALOG_ID = 'color-picker';

export type ColorPickerSlot = 'fg' | 'bg';

/** Side of the saturation/brightness field and height of the hue strip, CSS px. */
const FIELD_SIZE = 256;
const STRIP_WIDTH = 20;

/** Opens the colour picker on the foreground or background colour. */
export function openColorPicker(slot: ColorPickerSlot, store: AppStore = getAppStore()): void {
  openDialog(COLOR_PICKER_DIALOG_ID, { slot }, store);
}

interface PickerColour {
  rgb: Rgb;
  /** Unrounded, so dragging through greys keeps the hue and HSB edits stay smooth. */
  hsb: Hsb;
}

function fromRgb(rgb: Rgb, previous?: Hsb): PickerColour {
  return { rgb, hsb: rgbToHsb(rgb, previous) };
}

function fromHsb(hsb: Hsb): PickerColour {
  const clamped = clampHsb(hsb);
  return { rgb: hsbToRgb(clamped), hsb: clamped };
}

/** Sizes a canvas to `width × height` CSS px at the device pixel ratio and fills it per pixel. */
function paint(
  canvas: HTMLCanvasElement | null,
  width: number,
  height: number,
  colourAt: (u: number, v: number) => Rgb,
): void {
  if (!canvas) return;
  const ratio = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(width * ratio));
  const h = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const context = canvas.getContext('2d');
  if (!context) return;
  const image = context.createImageData(w, h);
  const data = image.data;
  for (let y = 0; y < h; y++) {
    const v = h === 1 ? 0 : y / (h - 1);
    for (let x = 0; x < w; x++) {
      const { r, g, b } = colourAt(w === 1 ? 0 : x / (w - 1), v);
      const i = (y * w + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
}

/** Position of a pointer inside an element as 0..1 fractions, clamped. */
function fractionIn(event: PointerEvent<HTMLElement>): { u: number; v: number } {
  const box = event.currentTarget.getBoundingClientRect();
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  return {
    u: clamp01((event.clientX - box.left) / Math.max(1, box.width)),
    v: clamp01((event.clientY - box.top) / Math.max(1, box.height)),
  };
}

/** Pointer drag on an element: down captures the pointer, move updates while pressed. */
function dragHandlers(apply: (u: number, v: number) => void) {
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus();
      const { u, v } = fractionIn(event);
      apply(u, v);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const { u, v } = fractionIn(event);
      apply(u, v);
    },
  };
}

function arrowStep(event: KeyboardEvent): number {
  return event.shiftKey ? 10 : 1;
}

interface ChannelFieldProps {
  short: string;
  label: string;
  value: number;
  max: number;
  unit?: string;
  cyclic?: boolean;
  onChange(value: number): void;
}

function ChannelField({ short, label, value, max, unit, cyclic, onChange }: ChannelFieldProps) {
  return (
    <>
      <span className="color-picker__channel" aria-hidden="true">
        {short}
      </span>
      <NumericField
        label={label}
        hideLabel
        value={value}
        min={0}
        max={max}
        unit={unit}
        cyclic={cyclic}
        width={64}
        data-testid={`picker-${label.toLowerCase()}`}
        onChange={onChange}
      />
    </>
  );
}

function ColorPickerDialog({ props, titleId, close }: DialogComponentProps) {
  const slot: ColorPickerSlot = props.slot === 'bg' ? 'bg' : 'fg';
  const [previous] = useState(
    () => parseHex(getAppStore().getState().colors[slot]) ?? { r: 0, g: 0, b: 0 },
  );
  const [colour, setColour] = useState<PickerColour>(() => fromRgb(previous));
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const fieldRef = useRef<HTMLCanvasElement>(null);
  const stripRef = useRef<HTMLCanvasElement>(null);

  const setRgb = (rgb: Rgb) => setColour((current) => fromRgb(rgb, current.hsb));
  const setHsb = (patch: Partial<Hsb>) =>
    setColour((current) => fromHsb({ ...current.hsb, ...patch }));

  const hue = colour.hsb.h;
  useLayoutEffect(() => {
    paint(fieldRef.current, FIELD_SIZE, FIELD_SIZE, (u, v) =>
      hsbToRgb({ h: hue, s: u * 100, b: (1 - v) * 100 }),
    );
  }, [hue]);
  useLayoutEffect(() => {
    paint(stripRef.current, STRIP_WIDTH, FIELD_SIZE, (_u, v) =>
      hsbToRgb({ h: (1 - v) * 360, s: 100, b: 100 }),
    );
  }, []);

  const shown = roundHsb(colour.hsb);
  const hex = formatHex(colour.rgb);
  const previousHex = formatHex(previous);

  const commitHex = (text: string) => {
    const parsed = parseHex(text);
    if (parsed) setRgb(parsed);
    setHexDraft(null);
  };

  const onFieldKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = arrowStep(event);
    const moves: Record<string, Partial<Hsb>> = {
      ArrowLeft: { s: colour.hsb.s - step },
      ArrowRight: { s: colour.hsb.s + step },
      ArrowUp: { b: colour.hsb.b + step },
      ArrowDown: { b: colour.hsb.b - step },
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    setHsb(move);
  };

  const onStripKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = arrowStep(event);
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const h = Math.round(colour.hsb.h) + (event.key === 'ArrowUp' ? step : -step);
    setHsb({ h: ((h % 360) + 360) % 360 });
  };

  const apply = () => {
    close();
    if (slot === 'bg') setBackground(hex);
    else setForeground(hex);
  };

  const fieldX = (colour.hsb.s / 100) * (FIELD_SIZE - 1);
  const fieldY = (1 - colour.hsb.b / 100) * (FIELD_SIZE - 1);
  const stripY = (1 - colour.hsb.h / 360) * (FIELD_SIZE - 1);

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          {slot === 'bg' ? 'Background Colour' : 'Foreground Colour'}
        </h2>
      </header>
      <div className="dialog__body color-picker" data-testid="color-picker">
        <div className="color-picker__well">
          <div
            className="color-picker__field"
            role="slider"
            tabIndex={0}
            aria-label="Saturation and brightness"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={shown.s}
            aria-valuetext={`Saturation ${shown.s}%, brightness ${shown.b}%`}
            data-testid="picker-field"
            style={{ width: FIELD_SIZE, height: FIELD_SIZE }}
            onKeyDown={onFieldKey}
            {...dragHandlers((u, v) => setHsb({ s: u * 100, b: (1 - v) * 100 }))}
          >
            <canvas ref={fieldRef} className="color-picker__canvas" aria-hidden="true" />
            <span
              className="color-picker__ring"
              aria-hidden="true"
              style={{ transform: `translate(${fieldX}px, ${fieldY}px)` }}
            />
          </div>
          <div
            className="color-picker__strip"
            role="slider"
            tabIndex={0}
            aria-label="Hue"
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={359}
            aria-valuenow={shown.h}
            aria-valuetext={`${shown.h}°`}
            data-testid="picker-strip"
            style={{ width: STRIP_WIDTH, height: FIELD_SIZE }}
            onKeyDown={onStripKey}
            {...dragHandlers((_u, v) => setHsb({ h: (1 - v) * 360 }))}
          >
            <canvas ref={stripRef} className="color-picker__canvas" aria-hidden="true" />
            <span
              className="color-picker__notch"
              aria-hidden="true"
              style={{ transform: `translateY(${stripY}px)` }}
            />
          </div>
        </div>
        <div className="color-picker__side">
          <div className="color-picker__compare">
            <span className="color-picker__caption">New</span>
            <span
              className="color-picker__swatch"
              data-testid="picker-new"
              data-color={hex}
              style={{ backgroundColor: hex }}
            />
            <button
              type="button"
              className="color-picker__swatch color-picker__swatch--previous"
              data-testid="picker-previous"
              data-color={previousHex}
              aria-label={`Previous colour ${previousHex}, restore`}
              style={{ backgroundColor: previousHex }}
              onClick={() => setRgb(previous)}
            />
            <span className="color-picker__caption">Previous</span>
          </div>
          <div className="color-picker__fields">
            <ChannelField
              short="H"
              label="Hue"
              value={shown.h}
              max={359}
              unit="°"
              cyclic
              onChange={(h) => setHsb({ h })}
            />
            <ChannelField
              short="S"
              label="Saturation"
              value={shown.s}
              max={100}
              unit="%"
              onChange={(s) => setHsb({ s })}
            />
            <ChannelField
              short="B"
              label="Brightness"
              value={shown.b}
              max={100}
              unit="%"
              onChange={(b) => setHsb({ b })}
            />
            <span className="color-picker__gap" aria-hidden="true" />
            <ChannelField
              short="R"
              label="Red"
              value={colour.rgb.r}
              max={255}
              onChange={(r) => setRgb({ ...colour.rgb, r })}
            />
            <ChannelField
              short="G"
              label="Green"
              value={colour.rgb.g}
              max={255}
              onChange={(g) => setRgb({ ...colour.rgb, g })}
            />
            <ChannelField
              short="B"
              label="Blue"
              value={colour.rgb.b}
              max={255}
              onChange={(b) => setRgb({ ...colour.rgb, b })}
            />
            <span className="color-picker__gap" aria-hidden="true" />
            <span className="color-picker__channel" aria-hidden="true">
              #
            </span>
            <span className="dialog-field" style={{ width: 64 }}>
              <input
                className="dialog-field__input dialog-field__input--number"
                type="text"
                aria-label="Hex"
                autoComplete="off"
                spellCheck={false}
                maxLength={7}
                data-testid="picker-hex"
                data-autofocus=""
                value={hexDraft ?? hex.slice(1).toUpperCase()}
                onChange={(event) => {
                  const text = event.target.value;
                  setHexDraft(text);
                  // A complete six-digit value applies while typing; shorthand applies on commit.
                  if (/^#?[0-9a-f]{6}$/i.test(text.trim())) setRgb(parseHex(text)!);
                }}
                onBlur={(event) => commitHex(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  // Enter commits the field; it does not also press OK.
                  event.preventDefault();
                  commitHex(event.currentTarget.value);
                  event.currentTarget.select();
                }}
              />
            </span>
          </div>
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button onClick={() => close()}>Cancel</Button>
          <Button variant="primary" data-dialog-primary="" onClick={apply}>
            OK
          </Button>
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: COLOR_PICKER_DIALOG_ID,
  component: ColorPickerDialog,
  width: 440,
};
