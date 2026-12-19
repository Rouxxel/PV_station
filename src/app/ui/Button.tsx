import type { ButtonHTMLAttributes, ReactNode } from 'react';
import './ui.css';

export type ButtonVariant = 'default' | 'primary' | 'destructive' | 'icon';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** `primary` is the one orange action per module; `icon` is the 28×28 tool button. */
  variant?: ButtonVariant;
  /**
   * Makes the button a latching toggle: `true`/`false` is exposed as `aria-pressed`.
   * Leave undefined for a momentary button.
   */
  latched?: boolean;
  /** Holds the momentary pressed look (e.g. while a shortcut key is held down). */
  pressed?: boolean;
  type?: 'button' | 'submit' | 'reset';
  children?: ReactNode;
}

/** Tactile push button (AESTHETICS.md §5.1). Native `<button>`: Enter and Space activate it. */
export function Button({
  variant = 'default',
  latched,
  pressed = false,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  const classes = ['btn'];
  if (variant !== 'default') classes.push(`btn--${variant}`);
  if (className) classes.push(className);
  return (
    <button
      {...rest}
      type={type}
      className={classes.join(' ')}
      aria-pressed={latched}
      data-pressed={pressed ? '' : undefined}
    >
      {children}
    </button>
  );
}
