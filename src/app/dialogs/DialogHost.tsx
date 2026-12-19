// Renders the store's open dialog. Dialogs register themselves: every `./*Dialog.tsx` module
// exports `dialog = { id, component }`, collected here with `import.meta.glob`, so adding a dialog
// adds a file and never edits this one.

import {
  useId,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { closeDialog } from '../../state/actions/ui';
import { useAppStore } from '../../state/store';
import './dialogs.css';

export interface DialogComponentProps {
  /** The props passed to `openDialog(id, props)`. */
  props: Record<string, unknown>;
  /** Id for the dialog's title element: the host labels the dialog with it. */
  titleId: string;
  /** Closes this dialog (same as Esc). */
  close(): void;
}

export interface DialogDefinition {
  id: string;
  component: ComponentType<DialogComponentProps>;
  /** Dialog width in px, a multiple of 40 (AESTHETICS.md §5.8). Default `400`. */
  width?: number;
}

export interface DialogModule {
  dialog: DialogDefinition;
}

/** Dialogs by id. Throws on a module without a `dialog` export or on a duplicate id. */
export function buildDialogRegistry(
  modules: Record<string, Partial<DialogModule>>,
): Map<string, DialogDefinition> {
  const registry = new Map<string, DialogDefinition>();
  for (const path of Object.keys(modules).sort()) {
    const definition = modules[path]?.dialog;
    if (!definition) throw new Error(`Dialog module "${path}" does not export \`dialog\``);
    if (registry.has(definition.id)) throw new Error(`Duplicate dialog id "${definition.id}"`);
    registry.set(definition.id, definition);
  }
  return registry;
}

const DIALOGS = buildDialogRegistry(
  import.meta.glob<DialogModule>('./*Dialog.tsx', { eager: true }),
);

const DEFAULT_WIDTH = 400;

const FOCUSABLE = [
  'button:not(:disabled)',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
}

/** Keys whose Enter press belongs to the element itself (activating it), not to the dialog. */
function ownsEnter(target: EventTarget): boolean {
  return (
    target instanceof HTMLButtonElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLAnchorElement
  );
}

interface FrameProps {
  definition: DialogDefinition;
  props: Record<string, unknown>;
}

/**
 * Modal frame: flat backdrop, focus trap (Tab cycles inside), Esc cancels, Enter runs the
 * enabled `[data-dialog-primary]` button. Focus moves to `[data-autofocus]` (else the dialog
 * itself) on open and returns to the element that had it when the dialog closes.
 */
function DialogFrame({ definition, props }: FrameProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const Component = definition.component;

  useLayoutEffect(() => {
    const opener = document.activeElement;
    const root = ref.current;
    if (root) {
      const target = root.querySelector<HTMLElement>('[data-autofocus]') ?? root;
      target.focus();
      if (target instanceof HTMLInputElement) target.select();
    }
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const root = event.currentTarget;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
    } else if (event.key === 'Enter' && !ownsEnter(event.target)) {
      event.preventDefault();
      const primary = root.querySelector<HTMLButtonElement>('[data-dialog-primary]');
      if (primary && !primary.disabled) primary.click();
    } else if (event.key === 'Tab') {
      const list = focusables(root);
      const first = list[0];
      const last = list[list.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  // Pressing on the backdrop must not move focus out of the dialog.
  const onBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) event.preventDefault();
  };

  return (
    <div className="dialog-backdrop" data-slot="dialog-backdrop" onMouseDown={onBackdropMouseDown}>
      <div
        ref={ref}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dialog-id={definition.id}
        tabIndex={-1}
        style={{ width: definition.width ?? DEFAULT_WIDTH }}
        onKeyDown={onKeyDown}
      >
        <Component props={props} titleId={titleId} close={() => closeDialog()} />
      </div>
    </div>
  );
}

/** Renders the open dialog, or nothing. An unknown dialog id renders nothing. */
export function DialogHost() {
  const dialog = useAppStore((state) => state.dialog);
  const definition = dialog ? DIALOGS.get(dialog.id) : undefined;
  if (!dialog || !definition) return null;
  return <DialogFrame key={dialog.id} definition={definition} props={dialog.props} />;
}
