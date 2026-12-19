import './ui.css';

export type LcdSize = 's' | 'm' | 'l';

export interface LcdProps {
  /** Pre-formatted value with fixed decimals, e.g. `100.0`. */
  value: string;
  unit?: string;
  /** Mono caption above the value, e.g. `ZOOM`. */
  caption?: string;
  /**
   * Unlit segments drawn behind the value, e.g. `888.8`. Only for readouts with a fixed
   * digit count; invisible in the lab (e-ink) theme.
   */
  ghost?: string;
  /** `s` 18px, `m` 28px (default), `l` 40px: at most one `l` per screen. */
  size?: LcdSize;
  className?: string;
  'data-testid'?: string;
}

/** Dot-matrix readout for live machine state (AESTHETICS.md §5.6). */
export function Lcd({
  value,
  unit,
  caption,
  ghost,
  size = 'm',
  className,
  'data-testid': testId,
}: LcdProps) {
  const classes = ['lcd', `lcd--${size}`];
  if (className) classes.push(className);
  return (
    <div className={classes.join(' ')} data-testid={testId}>
      {caption ? <span className="lcd__caption">{caption}</span> : null}
      <span className="lcd__readout">
        <span className="lcd__value">
          {ghost ? (
            <span className="lcd__ghost" aria-hidden="true">
              {ghost}
            </span>
          ) : null}
          <span className="lcd__digits">{value}</span>
        </span>
        {unit ? <span className="lcd__unit">{unit}</span> : null}
      </span>
    </div>
  );
}
