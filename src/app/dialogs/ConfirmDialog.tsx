// Generic confirmation dialog: a title, an optional message and a row of actions. Open it with
// `openConfirm`, which types the props the dialog reads back from the store.

import { useId } from 'react';
import { openDialog } from '../../state/actions/ui';
import { Button, type ButtonVariant } from '../ui/Button';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const CONFIRM_DIALOG_ID = 'confirm';

export interface ConfirmAction {
  label: string;
  /** At most one action should be `primary`: it is the one Enter runs. */
  variant?: Exclude<ButtonVariant, 'icon'>;
  disabled?: boolean;
  /** Mono note shown under the message and describing the button, e.g. why it is disabled. */
  hint?: string;
  /** Runs after the dialog has closed; omit for a plain Cancel. */
  run?(): void;
}

export interface ConfirmOptions {
  title: string;
  message?: string;
  /** Left to right; the primary action goes last (rightmost). */
  actions: readonly ConfirmAction[];
}

export function openConfirm(options: ConfirmOptions): void {
  openDialog(CONFIRM_DIALOG_ID, { ...options });
}

function ConfirmDialog({ props, titleId, close }: DialogComponentProps) {
  // Written only by `openConfirm`, so the shape is known.
  const { title, message, actions } = props as unknown as ConfirmOptions;
  const hintId = useId();
  const hint = actions.find((action) => action.hint !== undefined)?.hint;

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId} title={title}>
          {title}
        </h2>
      </header>
      {message === undefined && hint === undefined ? null : (
        <div className="dialog__body">
          {message === undefined ? null : <p className="dialog__text">{message}</p>}
          {hint === undefined ? null : (
            <p className="dialog__message" id={hintId}>
              {hint}
            </p>
          )}
        </div>
      )}
      <footer className="dialog__footer">
        <div className="dialog__actions">
          {actions.map((action) => (
            <Button
              key={action.label}
              variant={action.variant ?? 'default'}
              disabled={action.disabled}
              aria-describedby={action.hint === undefined ? undefined : hintId}
              data-dialog-primary={action.variant === 'primary' ? '' : undefined}
              onClick={() => {
                close();
                action.run?.();
              }}
            >
              {action.label}
            </Button>
          ))}
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = { id: CONFIRM_DIALOG_ID, component: ConfirmDialog };
