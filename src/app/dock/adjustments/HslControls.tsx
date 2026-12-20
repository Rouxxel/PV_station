import { useState } from 'react';
import type { HslParams, HslRange, HslRangeName } from '../../../core/adjustments/types';
import type { LayerId } from '../../../core/document/types';
import { previewAdjustmentParams, setAdjustmentParams } from '../../../state/actions/adjustments';
import { Fader } from '../../ui/Fader';
import { Knob } from '../../ui/Knob';

type RangeKey = 'master' | HslRangeName;

const RANGES: readonly { key: RangeKey; short: string; label: string }[] = [
  { key: 'master', short: 'MST', label: 'Master' },
  { key: 'reds', short: 'RED', label: 'Reds' },
  { key: 'yellows', short: 'YEL', label: 'Yellows' },
  { key: 'greens', short: 'GRN', label: 'Greens' },
  { key: 'cyans', short: 'CYN', label: 'Cyans' },
  { key: 'blues', short: 'BLU', label: 'Blues' },
  { key: 'magentas', short: 'MAG', label: 'Magentas' },
];

function rangeParams(params: HslParams, range: RangeKey): HslRange {
  return range === 'master' ? params.master : params.ranges[range];
}

function updateRange(
  params: HslParams,
  range: RangeKey,
  key: keyof HslRange,
  value: number,
): HslParams {
  const current = rangeParams(params, range);
  const updated = { ...current, [key]: value };
  if (range === 'master') return { ...params, master: updated };
  return { ...params, ranges: { ...params.ranges, [range]: updated } };
}

export interface HslControlsProps {
  layerId: LayerId;
  params: HslParams;
  disabled: boolean;
}

/**
 * HSL adjustment controls: a range selector, cyclic hue knob and saturation/lightness
 * faders. Controls stream preview params while dragged and commit once on release.
 */
export function HslControls({ layerId, params, disabled }: HslControlsProps) {
  const [range, setRange] = useState<RangeKey>('master');
  const values = rangeParams(params, range);
  const update = (key: keyof HslRange, value: number) => updateRange(params, range, key, value);
  const preview = (key: keyof HslRange) => (value: number) => {
    previewAdjustmentParams(layerId, update(key, value));
  };
  const commit = (key: keyof HslRange) => (value: number) => {
    setAdjustmentParams(layerId, update(key, value));
  };

  return (
    <div className="properties-panel__section hsl-controls" data-testid="hsl-controls">
      <div className="properties-panel__section-title">HSL</div>
      <div className="hsl-controls__ranges" role="group" aria-label="HSL range">
        {RANGES.map((choice) => (
          <button
            key={choice.key}
            type="button"
            className="hsl-controls__range"
            aria-label={choice.label}
            aria-pressed={choice.key === range}
            disabled={disabled}
            onClick={() => setRange(choice.key)}
          >
            {choice.short}
          </button>
        ))}
      </div>
      <div className="hsl-controls__grid">
        <Knob
          data-testid="hsl-hue"
          label="HUE"
          value={values.hue}
          min={-180}
          max={180}
          step={1}
          defaultValue={0}
          cyclic
          signed
          unit="°"
          previewLocally
          disabled={disabled}
          onChange={preview('hue')}
          onCommit={commit('hue')}
        />
        <div className="hsl-controls__faders">
          <Fader
            data-testid="hsl-saturation"
            label="SATURATION"
            value={values.saturation}
            min={-100}
            max={100}
            step={1}
            defaultValue={0}
            signed
            unit="%"
            length={88}
            previewLocally
            disabled={disabled}
            onChange={preview('saturation')}
            onCommit={commit('saturation')}
          />
          <Fader
            data-testid="hsl-lightness"
            label="LIGHTNESS"
            value={values.lightness}
            min={-100}
            max={100}
            step={1}
            defaultValue={0}
            signed
            unit="%"
            length={88}
            previewLocally
            disabled={disabled}
            onChange={preview('lightness')}
            onCommit={commit('lightness')}
          />
        </div>
      </div>
    </div>
  );
}
