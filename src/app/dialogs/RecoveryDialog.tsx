// Startup Recovery dialog: lists the recovery copies a previous session left behind (document name,
// file name, autosave time) with Restore / Discard per document and for all of them. Restored
// documents open unsaved; damaged copies can only be discarded. Closing the dialog keeps the copies
// for the next start.

import { useState } from 'react';
import {
  discardRecoveryItem,
  RECOVERY_DIALOG_ID,
  restoreRecoveryItem,
  type RecoveryDialogProps,
  type RecoveryItem,
} from '../../io/autosave';
import { fileNameOf } from '../../io/fileActions';
import { Button } from '../ui/Button';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

const pad = (value: number) => String(value).padStart(2, '0');

/** Local time as `YYYY-MM-DD HH:MM`. */
export function formatRecoveryTime(iso: string): string {
  const date = new Date(iso);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function RecoveryDialog({ props, titleId, close }: DialogComponentProps) {
  // Written only by `checkRecovery`, so the shape is known.
  const { items } = props as unknown as RecoveryDialogProps;
  const [pending, setPending] = useState<readonly RecoveryItem[]>(items);
  const [damaged, setDamaged] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const isDamaged = (item: RecoveryItem) => item.damaged || damaged.has(item.entry.docId);

  /** Runs `action` for each item; resolved items leave the list, which closes when empty. */
  const resolve = async (targets: readonly RecoveryItem[], action: 'restore' | 'discard') => {
    setBusy(true);
    const done = new Set<RecoveryItem>();
    const failed = new Set<string>();
    for (const item of targets) {
      try {
        if (action === 'discard') await discardRecoveryItem(item);
        else if (!item.damaged) await restoreRecoveryItem(item);
        done.add(item);
      } catch {
        failed.add(item.entry.docId);
      }
    }
    const remaining = pending.filter((item) => !done.has(item));
    setBusy(false);
    if (failed.size > 0) setDamaged((previous) => new Set([...previous, ...failed]));
    setPending(remaining);
    if (remaining.length === 0) close();
  };

  const restorable = pending.filter((item) => !isDamaged(item));

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Recover documents
        </h2>
      </header>
      <div className="dialog__body">
        <p className="dialog__text">
          PV Station did not close normally. These documents have unsaved changes from the last
          autosave.
        </p>
        <div role="list" aria-label="Recovered documents">
          {pending.map((item) => {
            const { entry } = item;
            const bad = isDamaged(item);
            const file = entry.originalPath === null ? 'NOT SAVED' : fileNameOf(entry.originalPath);
            return (
              <div
                key={entry.docId}
                role="listitem"
                className="dialog-form__control"
                data-testid="recovery-item"
                data-damaged={bad ? '' : undefined}
              >
                <div>
                  <p className="dialog__text" data-testid="recovery-name">
                    {entry.name}
                  </p>
                  <p className="dialog__message">
                    {file} {'// '}
                    {formatRecoveryTime(entry.savedAt)}
                  </p>
                  {bad ? <p className="dialog__message dialog__message--error">DAMAGED</p> : null}
                </div>
                <div className="dialog__actions">
                  <Button
                    disabled={busy}
                    aria-label={`Discard ${entry.name}`}
                    onClick={() => void resolve([item], 'discard')}
                  >
                    Discard
                  </Button>
                  {bad ? null : (
                    <Button
                      disabled={busy}
                      aria-label={`Restore ${entry.name}`}
                      onClick={() => void resolve([item], 'restore')}
                    >
                      Restore
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button disabled={busy} onClick={() => void resolve(pending, 'discard')}>
            Discard All
          </Button>
          <Button
            variant="primary"
            data-dialog-primary=""
            data-autofocus=""
            disabled={busy || restorable.length === 0}
            onClick={() => void resolve(restorable, 'restore')}
          >
            Restore All
          </Button>
        </div>
      </footer>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: RECOVERY_DIALOG_ID,
  component: RecoveryDialog,
  width: 480,
};
