import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  NumericField,
  clamp,
  emitDiscrete,
  normalizeValue,
  snapValue,
  valueForKey,
  valueSpec,
  valueText,
  type ValueControlProps,
} from './NumericField.tsx';
import './ui.css';

export type FaderOrientation = 'horizontal' | 'vertical';

export interface FaderProps extends ValueControlProps {
  orientation?: FaderOrientation;
  /** Travel length in px (multiple of 4). Default `120`. */
  length?: number;
  /** Show the editable numeric readout next to the fader. Default `true`. */
  readout?: boolean;
  /**
   * Keep the control's own visual value during a drag instead of expecting `value` to reflect
   * every `onChange` immediately. For render-only adjustment previews; ordinary controlled
   * controls keep the default controlled-component behaviour.
   */
  previewLocally?: boolean;
}

/** Cap size along the direction of travel; the cap is 16px across the groove. */
const CAP_ALONG = 10;
const TICK_FRACTIONS = Array.from({ length: 11 }, (_, index) => index / 10);

interface FaderDrag {
  pointerId: number;
  start: number;
  current: number;
  /** Track rectangle start along the travel axis, in client px. */
  origin: number;
  /** Pointer offset from the cap centre when the cap itself was grabbed. */
  grab: number;
}

/**
 * Linear fader (AESTHETICS.md §5.5): 2px recessed groove with ticks every 10%, a
 * 16×10 cap with an orange index line, the default→value span filled in `--text-3`.
 * Pointer-capture drag (live `onChange`, one `onCommit` on release), arrows ±step,
 * Shift ±10 steps, double-click or Alt-click resets.
 */
export function Fader({
  value,
  min,
  max,
  step,
  defaultValue,
  unit,
  decimals,
  signed = false,
  label,
  orientation = 'horizontal',
  length = 120,
  readout = true,
  previewLocally = false,
  onChange,
  onCommit,
  disabled = false,
  id,
  className,
  'data-testid': testId,
}: FaderProps) {
  const spec = valueSpec({ min, max, step, decimals });
  const resetValue = normalizeValue(spec, defaultValue ?? clamp(0, min, max));
  const labelId = `fader-label-${useId()}`;
  const drag = useRef<FaderDrag | null>(null);
  const [dragging, setDragging] = useState(false);
  // Render-only adjustment previews do not round-trip through the document store. Controls that
  // opt in carry their own value for the duration of a drag; all other uses stay fully controlled.
  const [previewValue, setPreviewValue] = useState<number | null>(null);
  const shownValue = previewLocally ? (previewValue ?? value) : value;
  const handleChange = (next: number) => {
    if (previewLocally) setPreviewValue(next);
    onChange?.(next);
  };
  const handleCommit = (next: number) => {
    if (previewLocally) setPreviewValue(null);
    onCommit?.(next);
  };
  const vertical = orientation === 'vertical';
  const travel = Math.max(1, length - CAP_ALONG);

  const range = max - min;
  const fractionOf = (v: number) => (range > 0 ? clamp((v - min) / range, 0, 1) : 0);
  const fraction = fractionOf(shownValue);
  const defaultFraction = fractionOf(resetValue);

  const along = (event: PointerEvent) => (vertical ? event.clientY : event.clientX);

  const valueAt = (state: FaderDrag, pointer: number) => {
    const offset = clamp((pointer - state.grab - state.origin - CAP_ALONG / 2) / travel, 0, 1);
    return snapValue(spec, min + (vertical ? 1 - offset : offset) * range);
  };

  const reset = () => emitDiscrete(resetValue, shownValue, handleChange, handleCommit);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    if (event.altKey) {
      event.preventDefault();
      reset();
      return;
    }
    const slider = event.currentTarget;
    slider.setPointerCapture(event.pointerId);
    const rect = slider.getBoundingClientRect();
    const origin = vertical ? rect.top : rect.left;
    const capCentre = origin + CAP_ALONG / 2 + (vertical ? 1 - fraction : fraction) * travel;
    const onCap = event.target instanceof Element && event.target.closest('.fader__cap');
    const state: FaderDrag = {
      pointerId: event.pointerId,
      start: shownValue,
      current: shownValue,
      origin,
      grab: onCap ? along(event) - capCentre : 0,
    };
    drag.current = state;
    setDragging(true);
    // A press on the groove jumps the cap to the pointer; a press on the cap keeps its grip.
    const next = valueAt(state, along(event));
    if (next !== state.current) {
      state.current = next;
      handleChange(next);
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const next = valueAt(state, along(event));
    if (next !== state.current) {
      state.current = next;
      handleChange(next);
    }
  };

  const end = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (state.current !== state.start || previewLocally) handleCommit(state.current);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const next = valueForKey(spec, shownValue, event.key, event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    emitDiscrete(next, shownValue, handleChange, handleCommit);
  };

  const low = Math.min(fraction, defaultFraction);
  const high = Math.max(fraction, defaultFraction);
  const sliderStyle = {
    [vertical ? 'height' : 'width']: length,
    '--fader-offset': `${(vertical ? 1 - fraction : fraction) * travel}px`,
    '--fader-fill-start': `${low * 100}%`,
    '--fader-fill-size': `${(high - low) * 100}%`,
  } as CSSProperties;

  const classes = ['fader'];
  if (className) classes.push(className);

  return (
    <div
      className={classes.join(' ')}
      data-orientation={orientation}
      data-disabled={disabled ? '' : undefined}
      data-testid={testId}
    >
      <span className="fader__label" id={labelId}>
        {label}
      </span>
      <div
        id={id}
        className="fader__slider"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={labelId}
        aria-orientation={orientation}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={shownValue}
        aria-valuetext={valueText(shownValue, spec, signed, unit)}
        aria-disabled={disabled || undefined}
        data-dragging={dragging ? '' : undefined}
        style={sliderStyle}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onDoubleClick={() => {
          if (!disabled) reset();
        }}
        onKeyDown={onKeyDown}
      >
        <span className="fader__groove" aria-hidden="true">
          <span className="fader__fill" />
        </span>
        {TICK_FRACTIONS.map((tick) => (
          <span
            key={tick}
            className="fader__tick"
            aria-hidden="true"
            style={{ '--fader-tick': `${vertical ? 1 - tick : tick}` } as CSSProperties}
          />
        ))}
        <span className="fader__cap" aria-hidden="true" />
      </div>
      {readout ? (
        <NumericField
          className="fader__readout"
          hideLabel
          label={label}
          value={shownValue}
          min={min}
          max={max}
          step={step}
          decimals={decimals}
          signed={signed}
          unit={unit}
          disabled={disabled}
          onChange={handleChange}
          onCommit={handleCommit}
        />
      ) : null}
    </div>
  );
}
