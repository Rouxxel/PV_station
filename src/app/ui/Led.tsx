import './ui.css';

export type LedColor = 'ok' | 'warn' | 'fault' | 'accent';
export type LedSize = 4 | 6 | 8;

export interface LedProps {
  on?: boolean;
  /** One of the four signal meanings (AESTHETICS.md §2.3). */
  color?: LedColor;
  /** 6px default, 4px in dense rows, 8px in module headers. */
  size?: LedSize;
  /** Live activity only (saving, loading). Solid on under reduced motion. */
  blink?: boolean;
  /** Accessible name when the LED is the only carrier of a state; omit when a caption sits next to it. */
  label?: string;
  className?: string;
}

/** Round status lamp (AESTHETICS.md §5.3). Its glow is the only blurred effect in the UI. */
export function Led({
  on = false,
  color = 'ok',
  size = 6,
  blink = false,
  label,
  className,
}: LedProps) {
  return (
    <span
      className={className ? `led ${className}` : 'led'}
      data-color={color}
      data-size={size}
      data-on={on ? '' : undefined}
      data-blink={on && blink ? '' : undefined}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
