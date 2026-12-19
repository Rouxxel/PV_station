import { useEffect, useEffectEvent, useId, useRef, type KeyboardEvent } from 'react';
import {
  NumericField,
  clamp,
  emitDiscrete,
  normalizeValue,
  useValueDrag,
  valueForKey,
  valueSpec,
  valueText,
  type ValueControlProps,
} from './NumericField.tsx';
import './ui.css';

export type KnobSize = 'default' | 'compact';

export interface KnobProps extends ValueControlProps {
  /** `default` = 28px cap, `compact` = 20px cap. */
  size?: KnobSize;
  /** Knurled cap texture. */
  knurl?: boolean;
}

/** 270° tick ring from −135° to +135°, one tick every 27°. */
const TICK_COUNT = 11;
const SWEEP = 270;
const START_ANGLE = -135;

/**
 * Rotary control for cyclic or angular parameters (AESTHETICS.md §5.4). Vertical drag:
 * 1px = 1 step, Shift = 0.1 step; Alt-click or double-click resets to the default; the
 * wheel moves one detent per notch; arrows ±1 step, Shift ±10. Always paired with an
 * editable numeric readout below.
 */
export function Knob({
  value,
  min,
  max,
  step,
  defaultValue,
  unit,
  decimals,
  signed = false,
  cyclic = false,
  label,
  size = 'default',
  knurl = false,
  onChange,
  onCommit,
  disabled = false,
  id,
  className,
  'data-testid': testId,
}: KnobProps) {
  const spec = valueSpec({ min, max, step, decimals, cyclic });
  const resetValue = normalizeValue(spec, defaultValue ?? clamp(0, min, max));
  const labelId = `knob-label-${useId()}`;
  const dialRef = useRef<HTMLDivElement>(null);
  const drag = useValueDrag({ axis: 'y', spec, value, disabled, onChange, onCommit });

  const range = max - min;
  const fraction = range > 0 ? clamp((value - min) / range, 0, 1) : 0;
  const angle = START_ANGLE + SWEEP * fraction;
  const defaultTick = Math.round((range > 0 ? (resetValue - min) / range : 0) * (TICK_COUNT - 1));

  const reset = () => emitDiscrete(resetValue, value, onChange, onCommit);

  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (disabled || event.deltaY === 0) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? spec.step : -spec.step;
    emitDiscrete(normalizeValue(spec, value + delta), value, onChange, onCommit);
  });

  useEffect(() => {
    const dial = dialRef.current;
    if (!dial) return;
    // Native listener: React's wheel handler is passive and cannot stop the page scrolling.
    const listener = (event: WheelEvent) => onWheel(event);
    dial.addEventListener('wheel', listener, { passive: false });
    return () => dial.removeEventListener('wheel', listener);
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const next = valueForKey(spec, value, event.key, event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    emitDiscrete(next, value, onChange, onCommit);
  };

  const classes = ['knob'];
  if (className) classes.push(className);

  return (
    <div
      className={classes.join(' ')}
      data-size={size}
      data-disabled={disabled ? '' : undefined}
      data-testid={testId}
    >
      <span className="knob__label" id={labelId}>
        {label}
      </span>
      <div
        ref={dialRef}
        id={id}
        className="knob__dial"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={labelId}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={valueText(value, spec, signed, unit)}
        aria-orientation="vertical"
        aria-disabled={disabled || undefined}
        data-dragging={drag.dragging ? '' : undefined}
        {...drag.handlers}
        onPointerDown={(event) => {
          if (!disabled && event.button === 0 && event.altKey) {
            event.preventDefault();
            reset();
            return;
          }
          drag.handlers.onPointerDown(event);
        }}
        onDoubleClick={() => {
          if (!disabled) reset();
        }}
        onKeyDown={onKeyDown}
      >
        {Array.from({ length: TICK_COUNT }, (_, index) => (
          <span
            key={index}
            className="knob__tick"
            data-default={index === defaultTick ? '' : undefined}
            aria-hidden="true"
            style={{
              transform: `translate(-50%, -50%) rotate(${START_ANGLE + (SWEEP / (TICK_COUNT - 1)) * index}deg) translateY(calc(-1 * var(--knob-tick-radius)))`,
            }}
          />
        ))}
        <span className="knob__cap" aria-hidden="true">
          <span
            className="knob__rotor"
            data-knurl={knurl ? '' : undefined}
            style={{ transform: `rotate(${angle}deg)` }}
          />
        </span>
      </div>
      <NumericField
        className="knob__readout"
        hideLabel
        label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        decimals={decimals}
        signed={signed}
        cyclic={cyclic}
        unit={unit}
        width={size === 'compact' ? 48 : 56}
        disabled={disabled}
        onChange={onChange}
        onCommit={onCommit}
      />
    </div>
  );
}
