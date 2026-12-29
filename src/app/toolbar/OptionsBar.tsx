import { useId } from 'react';
import { useStore } from 'zustand';
import { getAppStore, type AppStore } from '../../state/store';
import { PAINT_TOOL_IDS, paintBrushShape } from '../../tools/brush';
import type {
  ColourToolOption,
  SelectToolOption,
  Tool,
  ToolOption,
  ToolOptionsAction,
  ToolOptionValue,
} from '../../tools/types';
import { Button } from '../ui/Button.tsx';
import { NumericField } from '../ui/NumericField.tsx';
import { Switch } from '../ui/Switch.tsx';
import { appToolSource, type ToolSource } from './toolSource.ts';
import './toolbar.css';

type SetValue = (value: ToolOptionValue) => void;

function SelectField({
  option,
  value,
  onChange,
}: {
  option: SelectToolOption;
  value: string;
  onChange: SetValue;
}) {
  const id = useId();
  return (
    <span className="options-bar__field">
      <label className="options-bar__label" htmlFor={id}>
        {option.label}
      </label>
      <span className="select">
        <select
          id={id}
          className="select__input"
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        >
          {option.choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
        <span className="select__caret" aria-hidden="true">
          ▾
        </span>
      </span>
    </span>
  );
}

function ColourField({ option, value }: { option: ColourToolOption; value: string }) {
  return (
    <span className="options-bar__field">
      <span className="options-bar__label" aria-hidden="true">
        {option.label}
      </span>
      {/* The colour picker opens from here once it exists; until then the swatch only shows. */}
      <button
        type="button"
        className="options-bar__swatch"
        aria-label={`${option.label} ${value}`}
        data-color={value}
        style={{ backgroundColor: value }}
      />
    </span>
  );
}

function OptionControl({
  option,
  value,
  onChange,
}: {
  option: ToolOption;
  value: ToolOptionValue;
  onChange: SetValue;
}) {
  switch (option.type) {
    case 'number':
      return (
        <NumericField
          className="options-bar__number"
          label={option.label}
          value={value as number}
          min={option.min}
          max={option.max}
          step={option.step}
          decimals={option.decimals}
          unit={option.unit}
          defaultValue={option.default}
          onChange={onChange}
        />
      );
    case 'select':
      return <SelectField option={option} value={value as string} onChange={onChange} />;
    case 'toggle':
      return <Switch label={option.label} checked={value as boolean} onCheckedChange={onChange} />;
    case 'colour':
      return <ColourField option={option} value={value as string} />;
  }
}

/** Monoline 16px glyphs of the options bar action buttons. */
const ACTION_GLYPHS: Record<ToolOptionsAction['icon'], string> = {
  commit: 'M2.5 8.5L6 12L13.5 4',
  cancel: 'M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5',
};

function ActionButton({ action }: { action: ToolOptionsAction }) {
  return (
    <Button
      className="options-bar__action"
      data-action={action.key}
      aria-label={action.label}
      title={action.label}
      onClick={() => action.run()}
    >
      <svg className="options-bar__glyph" viewBox="0 0 16 16" aria-hidden="true">
        <path d={ACTION_GLYPHS[action.icon]} />
      </svg>
    </Button>
  );
}

function ToolOptions({ tool, source, store }: { tool: Tool; source: ToolSource; store: AppStore }) {
  // Subscribing to this tool's stored record re-renders the bar on every option change.
  useStore(store, (state) => state.toolOptions[tool.id]);
  const values = source.options(tool.id, store);
  const options =
    PAINT_TOOL_IDS.includes(tool.id) && paintBrushShape(values) !== 'round'
      ? tool.optionsSchema.filter((option) => option.key !== 'hardness')
      : tool.optionsSchema;
  return (
    <>
      {options.map((option) => (
        <OptionControl
          key={`${tool.id}.${option.key}`}
          option={option}
          value={values[option.key]!}
          onChange={(value) => source.setOption(tool.id, option.key, value, store)}
        />
      ))}
      {tool.optionsActions?.map((action) => (
        <ActionButton key={`${tool.id}.${action.key}`} action={action} />
      ))}
    </>
  );
}

export interface OptionsBarProps {
  source?: ToolSource;
  store?: AppStore;
}

/**
 * The active tool's options, rendered from its `optionsSchema` (AESTHETICS.md §4.5): tool name
 * on the left, then each option with its mono label left of the field. Values persist per tool
 * in `toolOptions`.
 */
export function OptionsBar({ source = appToolSource, store = getAppStore() }: OptionsBarProps) {
  const activeToolId = useStore(store, (state) => state.activeToolId);
  const tool = source.get(activeToolId);
  return (
    <section
      className="slot grain options-bar"
      data-slot="options"
      aria-label="Tool options"
      data-tool={tool?.id}
    >
      <span className="options-bar__tool" data-testid="options-tool-name">
        {tool ? tool.label : 'No tool'}
      </span>
      {tool && (tool.optionsSchema.length > 0 || (tool.optionsActions?.length ?? 0) > 0) ? (
        <div className="options-bar__fields">
          <ToolOptions key={tool.id} tool={tool} source={source} store={store} />
        </div>
      ) : null}
    </section>
  );
}
