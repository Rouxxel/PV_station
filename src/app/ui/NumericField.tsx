import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import './ui.css';

/** Contract shared by every value control (NumericField, Fader, Knob). */
export interface ValueControlProps {
  value: number;
  min: number;
  max: number;
  /** Size of one detent. Default `1`. */
  step?: number;
  /** Value restored by double-click / Alt-click. Default: `0` clamped into range. */
  defaultValue?: number;
  /** Unit suffix shown in `--text-3` and read out in `aria-valuetext`, e.g. `%`, `EV`, `°`. */
  unit?: string;
  /** Fixed decimals for display. Default: the number of decimals in `step`. */
  decimals?: number;
  /** Always show the sign (`+12`, `−4`, `0`). */
  signed?: boolean;
  /** Wrap from max back to min instead of clamping (angles, hue). */
  cyclic?: boolean;
  /** Silkscreen label; also the accessible name. */
  label: string;
  /** Fires live on every value change (drag, wheel, key, typed commit). */
  onChange?: (value: number) => void;
  /** Fires exactly once per gesture: drag release, wheel notch, key press, Enter. */
  onCommit?: (value: number) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  'data-testid'?: string;
}

export interface ValueSpec {
  min: number;
  max: number;
  step: number;
  decimals: number;
  cyclic: boolean;
}

const MINUS = '\u2212';

function decimalsOf(step: number): number {
  const text = String(step);
  const exponent = /e-(\d+)$/.exec(text);
  if (exponent) return Number(exponent[1]);
  return (text.split('.')[1] ?? '').length;
}

/** Resolves the optional parts of the shared contract into a complete value spec. */
export function valueSpec(props: {
  min: number;
  max: number;
  step?: number;
  decimals?: number;
  cyclic?: boolean;
}): ValueSpec {
  const step = props.step && props.step > 0 ? props.step : 1;
  return {
    min: props.min,
    max: props.max,
    step,
    decimals: props.decimals ?? decimalsOf(step),
    cyclic: props.cyclic ?? false,
  };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const rounded = Number(value.toFixed(decimals));
  return rounded === 0 ? 0 : rounded; // never -0
}

/** Clamps (or wraps, for cyclic controls) and rounds to the display precision. */
export function normalizeValue(spec: ValueSpec, raw: number): number {
  let value = raw;
  if (spec.cyclic) {
    const range = spec.max - spec.min;
    if (range > 0) value = ((((value - spec.min) % range) + range) % range) + spec.min;
  } else {
    value = clamp(value, spec.min, spec.max);
  }
  const rounded = roundTo(value, spec.decimals);
  // Rounding can land exactly on max for a cyclic control (e.g. 359.99 → 360): wrap that too.
  return spec.cyclic && rounded >= spec.max && spec.max > spec.min ? spec.min : rounded;
}

/** Snaps to the step grid anchored at `min`, then normalizes. */
export function snapValue(spec: ValueSpec, raw: number): number {
  const steps = Math.round((raw - spec.min) / spec.step);
  return normalizeValue(spec, spec.min + steps * spec.step);
}

/** Tabular readout text: fixed decimals, U+2212 minus, optional `+` sign, `0` unsigned. */
export function formatValue(value: number, decimals: number, signed = false): string {
  const fixed = Math.abs(value).toFixed(decimals);
  if (Number(fixed) === 0) return fixed;
  if (value < 0) return `${MINUS}${fixed}`;
  return signed ? `+${fixed}` : fixed;
}

/** Parses typed text; accepts `−`/`–`/`-`, `+`, a comma decimal and a trailing unit. */
export function parseValue(text: string): number | null {
  const cleaned = text
    .replace(/[\u2212\u2013]/g, '-')
    .replace(/,/g, '.')
    .replace(/\s/g, '');
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) ? value : null;
}

export function valueText(value: number, spec: ValueSpec, signed: boolean, unit?: string) {
  const text = formatValue(value, spec.decimals, signed);
  return unit ? `${text} ${unit}` : text;
}

/**
 * Maps a key press to a target value (arrows ±step, Shift ±10 steps, PageUp/PageDown
 * ±10 steps, Home/End min/max). Returns `null` for keys the controls do not handle.
 */
export function valueForKey(
  spec: ValueSpec,
  value: number,
  key: string,
  shift: boolean,
): number | null {
  const big = spec.step * 10;
  const small = shift ? big : spec.step;
  switch (key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return normalizeValue(spec, value + small);
    case 'ArrowDown':
    case 'ArrowLeft':
      return normalizeValue(spec, value - small);
    case 'PageUp':
      return normalizeValue(spec, value + big);
    case 'PageDown':
      return normalizeValue(spec, value - big);
    case 'Home':
      return spec.min;
    case 'End':
      return spec.cyclic ? normalizeValue(spec, spec.max) : spec.max;
    default:
      return null;
  }
}

/** Applies a discrete change (key, wheel notch, reset): one change and one commit. */
export function emitDiscrete(
  next: number,
  current: number,
  onChange?: (value: number) => void,
  onCommit?: (value: number) => void,
) {
  if (next === current) return;
  onChange?.(next);
  onCommit?.(next);
}

interface DragState {
  pointerId: number;
  anchorPos: number;
  anchorValue: number;
  raw: number;
  fine: boolean;
  start: number;
  current: number;
}

/**
 * Relative drag for knobs (vertical, up = more) and scrubby labels (horizontal,
 * right = more): 1px = 1 step, Shift = 0.1 step. Uses pointer capture, emits
 * `onChange` live and `onCommit` once on release when the value changed.
 */
export function useValueDrag(options: {
  axis: 'x' | 'y';
  spec: ValueSpec;
  value: number;
  disabled?: boolean;
  onChange?: (value: number) => void;
  onCommit?: (value: number) => void;
  /** Commit even when the release value equals the start value (needed by render-only previews). */
  commitUnchanged?: boolean;
}) {
  const { axis, spec, value, disabled, onChange, onCommit, commitUnchanged } = options;
  const drag = useRef<DragState | null>(null);
  const dragged = useRef(false);
  const [dragging, setDragging] = useState(false);

  const position = (event: PointerEvent) => (axis === 'x' ? event.clientX : -event.clientY);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (disabled || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      anchorPos: position(event),
      anchorValue: value,
      raw: value,
      fine: event.shiftKey,
      start: value,
      current: value,
    };
    dragged.current = false;
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const pos = position(event);
    if (event.shiftKey !== state.fine) {
      // Re-anchor when the modifier changes so the value does not jump.
      state.anchorPos = pos;
      state.anchorValue = state.raw;
      state.fine = event.shiftKey;
    }
    if (pos === state.anchorPos && state.raw === state.anchorValue) return;
    dragged.current = true;
    const delta = (pos - state.anchorPos) * spec.step * (state.fine ? 0.1 : 1);
    const raw = state.anchorValue + delta;
    // Clamp the raw value too, so reversing at the end of travel responds immediately.
    state.raw = spec.cyclic ? raw : clamp(raw, spec.min, spec.max);
    if (state.raw !== raw) {
      state.anchorPos = pos;
      state.anchorValue = state.raw;
    }
    const next = normalizeValue(spec, state.raw);
    if (next !== state.current) {
      state.current = next;
      onChange?.(next);
    }
  };

  const end = (event: PointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (state.current !== state.start || commitUnchanged) onCommit?.(state.current);
  };

  return {
    dragging,
    /** True when the last gesture actually moved (used to swallow the trailing click). */
    dragged,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
    },
  };
}

export interface NumericFieldProps extends ValueControlProps {
  /** Hide the visible label (e.g. a knob/fader readout); it stays the accessible name. */
  hideLabel?: boolean;
  /** Field width in px (multiple of 4). Default `64`. */
  width?: number;
  /** Commit a label scrub even when its release value equals its start value. */
  commitUnchanged?: boolean;
}

/**
 * Recessed numeric field (AESTHETICS.md §5.5): mono, right-aligned, tabular, unit in
 * `--text-3`. Typing commits on Enter or blur (clamped to range), Esc reverts, arrows
 * step ±step / Shift ±10 steps. Dragging the label horizontally scrubs the value.
 */
export function NumericField({
  value,
  min,
  max,
  step,
  decimals,
  cyclic,
  unit,
  signed = false,
  label,
  hideLabel = false,
  width = 64,
  commitUnchanged = false,
  onChange,
  onCommit,
  disabled = false,
  id,
  className,
  'data-testid': testId,
}: NumericFieldProps) {
  const spec = valueSpec({ min, max, step, decimals, cyclic });
  const generatedId = useId();
  const inputId = id ?? `numfield-${generatedId}`;
  const [draft, setDraft] = useState<string | null>(null);
  // Bumped whenever the draft is replaced while focused, so the effect below re-selects.
  const [selectRequest, setSelectRequest] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const edited = useRef(false);
  const selectOnMouseUp = useRef(false);
  const scrub = useValueDrag({
    axis: 'x',
    spec,
    value,
    disabled,
    onChange,
    onCommit,
    commitUnchanged,
  });
  const formatted = formatValue(value, spec.decimals, signed);

  /** Commits typed text (clamped or wrapped into range) and returns the text to show. */
  const commitText = (input: HTMLInputElement): string => {
    if (!edited.current) return formatted;
    edited.current = false;
    const parsed = parseValue(input.value);
    const next = parsed === null ? value : normalizeValue(spec, parsed);
    emitDiscrete(next, value, onChange, onCommit);
    return formatValue(next, spec.decimals, signed);
  };

  const replaceDraft = (text: string) => {
    edited.current = false;
    setDraft(text);
    setSelectRequest((count) => count + 1);
  };

  // Keep the whole value selected so the next keystroke replaces it. This runs in the
  // same task as the key press that replaced the draft (after React wrote the new text,
  // which moves the caret to the end), so a keystroke that follows immediately can never
  // land before the selection does.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (selectRequest > 0 && input && document.activeElement === input) input.select();
  }, [selectRequest]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    if (event.key === 'Enter') {
      event.preventDefault();
      replaceDraft(commitText(input));
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      replaceDraft(formatted);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = valueForKey(spec, value, event.key, event.shiftKey);
      if (next === null) return;
      emitDiscrete(next, value, onChange, onCommit);
      replaceDraft(formatValue(next, spec.decimals, signed));
    }
  };

  const classes = ['numfield'];
  if (className) classes.push(className);

  return (
    <div
      className={classes.join(' ')}
      data-disabled={disabled ? '' : undefined}
      data-scrubbing={scrub.dragging ? '' : undefined}
      data-testid={testId}
    >
      {hideLabel ? null : (
        <label
          className="numfield__label"
          htmlFor={inputId}
          {...scrub.handlers}
          onClick={(event) => {
            // A scrub ends with a click on the label: do not move focus into the field.
            if (scrub.dragged.current) event.preventDefault();
          }}
        >
          {label}
        </label>
      )}
      <span className="numfield__box" style={{ width }}>
        <input
          ref={inputRef}
          id={inputId}
          className="numfield__input"
          type="text"
          inputMode="decimal"
          role="spinbutton"
          autoComplete="off"
          spellCheck={false}
          aria-label={hideLabel ? label : undefined}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          aria-valuetext={valueText(value, spec, signed, unit)}
          disabled={disabled}
          value={draft ?? formatted}
          onPointerDown={(event) => {
            selectOnMouseUp.current = document.activeElement !== event.currentTarget;
          }}
          onMouseUp={(event) => {
            if (selectOnMouseUp.current) event.preventDefault();
            selectOnMouseUp.current = false;
          }}
          onFocus={(event) => {
            edited.current = false;
            setDraft(formatted);
            event.currentTarget.select();
          }}
          onBlur={(event) => {
            commitText(event.currentTarget);
            setDraft(null);
          }}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            edited.current = true;
            setDraft(event.target.value);
          }}
          onKeyDown={onKeyDown}
        />
        {unit ? (
          <span className="numfield__unit" aria-hidden="true">
            {`\u2009${unit}`}
          </span>
        ) : null}
      </span>
    </div>
  );
}
