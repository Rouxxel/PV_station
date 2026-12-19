import { Led, type LedColor } from './Led.tsx';
import './ui.css';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Silkscreen caption, e.g. `OFFLINE`. Also the accessible name. */
  label: string;
  disabled?: boolean;
  onText?: string;
  offText?: string;
  /** Colour of the switch's status LED when on. */
  ledColor?: LedColor;
  id?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Hardware slide switch (AESTHETICS.md §5.2): `role="switch"` on a native button,
 * so Space (and Enter) toggle it and `aria-checked` carries the state.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled = false,
  onText = 'ON',
  offText = 'OFF',
  ledColor = 'ok',
  id,
  className,
  'data-testid': testId,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      className={className ? `switch ${className}` : 'switch'}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onCheckedChange?.(!checked)}
    >
      <span className="switch__caption" aria-hidden="true">
        {label}
      </span>
      <span className="switch__track" aria-hidden="true">
        <span className="switch__thumb" />
      </span>
      <span className="switch__state" aria-hidden="true">
        {checked ? onText : offText}
      </span>
      <Led on={checked && !disabled} color={ledColor} size={6} />
    </button>
  );
}
