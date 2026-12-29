import { useId, useState } from 'react';
import { FILTER_LABELS, GRAIN_FIELDS, SHARPEN_FIELDS } from '../../core/filters/filters';
import { applyFilter, filterTarget } from '../../state/actions/filters';
import { getAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { NumericField } from '../ui/NumericField';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const FILTER_DIALOG_ID = 'filter';

const INITIAL_FIELDS = {
  amount: GRAIN_FIELDS.amount.initial,
  radius: SHARPEN_FIELDS.radius.initial,
  threshold: SHARPEN_FIELDS.threshold.initial,
  size: GRAIN_FIELDS.size.initial,
};

function FilterDialog({ props, titleId, close }: DialogComponentProps) {
  const kind = props.kind === 'grain' ? 'grain' : 'sharpen';
  const store = getAppStore();
  const [target] = useState(() => filterTarget(store.getState()));
  const [values, setValues] = useState<Record<keyof typeof INITIAL_FIELDS, number>>(() => ({
    ...INITIAL_FIELDS,
    amount: kind === 'grain' ? GRAIN_FIELDS.amount.initial : SHARPEN_FIELDS.amount.initial,
  }));
  const [seed] = useState(() => Math.floor(Math.random() * 0x100000000));
  const [status, setStatus] = useState<'idle' | 'working' | 'error' | 'stale'>('idle');
  const fieldPrefix = useId();
  const working = status === 'working';
  const fields = kind === 'grain' ? GRAIN_FIELDS : SHARPEN_FIELDS;
  const parameters = Object.entries(fields) as [
    keyof typeof INITIAL_FIELDS,
    ParameterProps['field'],
  ][];
  const cancelId = fieldPrefix + '-cancel';
  const { amount, radius, threshold, size } = values;

  const apply = async () => {
    if (!target || working || status === 'stale') return;
    const dialog = store.getState().dialog;
    const request = new AbortController();
    // The host closes on Escape and can replace the dialog without calling its Cancel button.
    const unsubscribe = store.subscribe((state) => {
      if (state.dialog !== dialog) request.abort();
    });
    document.getElementById(cancelId)?.focus();
    setStatus('working');
    try {
      const result = await applyFilter(
        target,
        kind === 'grain' ? { kind, amount, size, seed } : { kind, amount, radius, threshold },
        request.signal,
        store,
      );
      if (request.signal.aborted) return;
      if (result === 'stale') setStatus('stale');
      else close();
    } catch {
      if (!request.signal.aborted) setStatus('error');
    } finally {
      unsubscribe();
    }
  };

  return (
    <>
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          {FILTER_LABELS[kind]}
        </h2>
      </header>
      <div className="dialog__body">
        <div className="dialog-form">
          {parameters.map(([key, field]) => {
            const id = fieldPrefix + key;
            return (
              <Parameter
                key={key}
                id={id}
                field={field}
                value={values[key]}
                disabled={working}
                onChange={(value) => setValues((current) => ({ ...current, [key]: value }))}
              />
            );
          })}
          {working ? (
            <p className="dialog-form__note dialog__message" role="status">
              Applying…
            </p>
          ) : null}
          {status === 'error' ? (
            <p className="dialog-form__note dialog__message dialog__message--error" role="alert">
              Filter failed. Try again.
            </p>
          ) : null}
          {status === 'stale' || !target ? (
            <p className="dialog-form__note dialog__message dialog__message--error" role="alert">
              The original layer is no longer available. Reopen the filter.
            </p>
          ) : null}
        </div>
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button id={cancelId} onClick={() => close()}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!target || working || status === 'stale'}
            data-dialog-primary=""
            onClick={() => void apply()}
          >
            Apply
          </Button>
        </div>
      </footer>
    </>
  );
}

interface ParameterProps {
  id: string;
  field: { label: string; min: number; max: number; unit: string };
  value: number;
  disabled: boolean;
  onChange(value: number): void;
}

function Parameter({ id, field, value, disabled, onChange }: ParameterProps) {
  return (
    <>
      <label className="dialog-form__label" htmlFor={id}>
        {field.label}
      </label>
      <div className="dialog-form__control">
        <NumericField
          {...field}
          id={id}
          value={value}
          onChange={onChange}
          disabled={disabled}
          width={100}
          hideLabel
        />
      </div>
    </>
  );
}

export const dialog: DialogDefinition = {
  id: FILTER_DIALOG_ID,
  component: FilterDialog,
  width: 360,
};
