// Edit > Fill… (Shift+F5): contents (Foreground / Background / Colour… / Black / White /
// 50 % Grey), opacity and blend mode, then `fillSelection` (one undoable `Fill` step on the
// selection, or the whole layer/mask without one). Colour… shows a hex field with a swatch.
//
// Also exports the dialog building blocks shared with the Stroke dialog: `DialogSelect` (the
// recessed select of AESTHETICS §5.7, styled like the Layers panel's blend select), the blend
// mode choices and the hex colour field. The last confirmed options are remembered per session.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { parseHex } from '../../core/color/convert';
import type { BlendMode } from '../../core/document/types';
import { fillSelection, type FillContents, type FillOptions } from '../../state/actions/fill';
import { getAppStore } from '../../state/store';
import { BLEND_LABELS } from '../dock/LayersPanel';
import { Button } from '../ui/Button';
import { NumericField } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const FILL_DIALOG_ID = 'fill';

export interface SelectChoice<T extends string> {
  value: T;
  label: string;
}

/** Choices in list order; `null` draws a separator. */
export type SelectChoices<T extends string> = readonly (SelectChoice<T> | null)[];

const BLEND_ORDER: readonly (BlendMode | null)[] = [
  'normal',
  null,
  'darken',
  'multiply',
  'color-burn',
  null,
  'lighten',
  'screen',
  'color-dodge',
  null,
  'overlay',
  'soft-light',
  'hard-light',
  null,
  'difference',
  'exclusion',
];

/** The 12 blend modes in Photoshop's grouping. */
export const BLEND_CHOICES: SelectChoices<BlendMode> = BLEND_ORDER.map((mode) =>
  mode === null ? null : { value: mode, label: BLEND_LABELS[mode] },
);

const CONTENTS_CHOICES: SelectChoices<FillContents> = [
  { value: 'foreground', label: 'Foreground Colour' },
  { value: 'background', label: 'Background Colour' },
  { value: 'color', label: 'Colour\u2026' },
  null,
  { value: 'black', label: 'Black' },
  { value: 'grey', label: '50 % Grey' },
  { value: 'white', label: 'White' },
];

/** The list sits above the dialog backdrop (z-index 100). */
const LIST_Z_INDEX = 110;

interface DialogSelectProps<T extends string> {
  label: string;
  value: T;
  choices: SelectChoices<T>;
  onChange(value: T): void;
  'data-testid'?: string;
}

/**
 * Recessed select (AESTHETICS §5.7): opens instantly below the field, the highlighted row
 * inverts; arrows move, Enter/Space/click choose, Escape or a click outside closes.
 */
export function DialogSelect<T extends string>({
  label,
  value,
  choices,
  onChange,
  'data-testid': testId,
}: DialogSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState<T | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const optionPrefix = useId();
  const options = choices.filter((choice): choice is SelectChoice<T> => choice !== null);
  const current = options.find((choice) => choice.value === value);

  const close = (chosen: T | null) => {
    setOpen(false);
    setHighlight(null);
    if (chosen !== null) onChange(chosen);
    buttonRef.current?.focus();
  };

  const show = () => {
    const rect = buttonRef.current!.getBoundingClientRect();
    setPosition({ left: Math.round(rect.left), top: Math.round(rect.bottom), width: rect.width });
    setHighlight(value);
    setOpen(true);
  };

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    list.focus();
    const button = buttonRef.current!.getBoundingClientRect();
    const height = list.getBoundingClientRect().height;
    if (button.bottom + height > window.innerHeight && button.top - height >= 0) {
      setPosition((pos) => ({ ...pos, top: Math.round(button.top - height) }));
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
      setHighlight(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close(null);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      close(highlight);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = highlight === null ? -1 : options.findIndex((o) => o.value === highlight);
      const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
      setHighlight(options[Math.max(0, Math.min(options.length - 1, next))]!.value);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="layers-panel__select"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        data-value={value}
        onClick={() => (open ? close(null) : show())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className="layers-panel__select-value">{current?.label ?? value}</span>
        <span className="layers-panel__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open
        ? createPortal(
            <div
              ref={listRef}
              className="layers-panel__blend-list"
              role="listbox"
              aria-label={label}
              tabIndex={-1}
              aria-activedescendant={
                highlight === null ? undefined : `${optionPrefix}-${highlight}`
              }
              style={{
                left: position.left,
                top: position.top,
                minWidth: position.width,
                zIndex: LIST_Z_INDEX,
              }}
              onKeyDown={onListKey}
            >
              {choices.map((choice, index) =>
                choice === null ? (
                  <div key={`sep-${index}`} className="layers-panel__blend-sep" role="separator" />
                ) : (
                  <div
                    key={choice.value}
                    id={`${optionPrefix}-${choice.value}`}
                    role="option"
                    className="layers-panel__blend-option"
                    aria-selected={choice.value === value}
                    data-value={choice.value}
                    data-highlighted={choice.value === highlight ? '' : undefined}
                    onPointerEnter={() => setHighlight(choice.value)}
                    onClick={() => close(choice.value)}
                  >
                    {choice.label}
                  </div>
                ),
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

interface HexFieldProps {
  id: string;
  value: string;
  onChange(text: string): void;
  invalidId: string;
  autoFocus?: boolean;
  'data-testid'?: string;
}

/** `#rrggbb` text field with a colour swatch; invalid text is shown and rejected. */
export function HexColorField({
  id,
  value,
  onChange,
  invalidId,
  autoFocus,
  'data-testid': testId,
}: HexFieldProps) {
  const rgb = parseHex(value);
  const valid = rgb !== null;
  const swatch = rgb ? `rgb(${rgb.r} ${rgb.g} ${rgb.b})` : 'transparent';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--sp-1)' }}>
      <span
        aria-hidden="true"
        data-testid={testId ? `${testId}-swatch` : undefined}
        style={{
          width: 20,
          height: 20,
          flex: '0 0 auto',
          background: swatch,
          border: 'var(--line) solid var(--hairline-strong)',
        }}
      />
      <span className="dialog-field" style={{ width: 88 }} data-invalid={valid ? undefined : ''}>
        <input
          id={id}
          className="dialog-field__input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={7}
          aria-invalid={!valid}
          aria-describedby={valid ? undefined : invalidId}
          data-autofocus={autoFocus ? '' : undefined}
          data-testid={testId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </span>
    </span>
  );
}

/** `#rrggbb` of valid hex text, else null. */
export function normalizedHex(text: string): string | null {
  const rgb = parseHex(text);
  if (!rgb) return null;
  return `#${[rgb.r, rgb.g, rgb.b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

let lastFill: { contents: FillContents; color: string; opacity: number; blendMode: BlendMode } = {
  contents: 'foreground',
  color: '',
  opacity: 100,
  blendMode: 'normal',
};

function FillDialog({ titleId, close }: DialogComponentProps) {
  const [contents, setContents] = useState<FillContents>(lastFill.contents);
  const [colorText, setColorText] = useState(
    () => lastFill.color || getAppStore().getState().colors.fg,
  );
  const [opacity, setOpacity] = useState(lastFill.opacity);
  const [blendMode, setBlendMode] = useState<BlendMode>(lastFill.blendMode);
  const colorId = useId();
  const errorId = useId();
  const color = normalizedHex(colorText);
  const valid = contents !== 'color' || color !== null;

  const apply = () => {
    if (!valid) return;
    lastFill = { contents, color: color ?? lastFill.color, opacity, blendMode };
    const options: FillOptions = { contents, opacity: opacity / 100, blendMode };
    if (contents === 'color' && color) options.color = color;
    close();
    void fillSelection(options);
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Fill
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          <span className="dialog-form__label">Contents</span>
          <div className="dialog-form__control">
            <DialogSelect<FillContents>
              label="Contents"
              value={contents}
              choices={CONTENTS_CHOICES}
              onChange={setContents}
              data-testid="fill-contents"
            />
          </div>
          {contents === 'color' ? (
            <>
              <label className="dialog-form__label" htmlFor={colorId}>
                Colour
              </label>
              <div className="dialog-form__control">
                <HexColorField
                  id={colorId}
                  value={colorText}
                  onChange={setColorText}
                  invalidId={errorId}
                  data-testid="fill-color"
                />
              </div>
              {color === null ? (
                <div className="dialog-form__note" id={errorId} role="alert">
                  <p className="dialog__message dialog__message--error">
                    INVALID COLOUR // #RRGGBB
                  </p>
                </div>
              ) : null}
            </>
          ) : null}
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
              data-testid="fill-opacity"
            />
          </div>
          <span className="dialog-form__label">Mode</span>
          <div className="dialog-form__control">
            <DialogSelect<BlendMode>
              label="Blend mode"
              value={blendMode}
              choices={BLEND_CHOICES}
              onChange={setBlendMode}
              data-testid="fill-blend"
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
  id: FILL_DIALOG_ID,
  component: FillDialog,
};
