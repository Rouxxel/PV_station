import {
  defaultSplitToneParams,
  EXTENDED_AMOUNT_MAX,
  EXTENDED_AMOUNT_MIN,
  SPLIT_TONE_HUE_MAX,
  type ExtendedAdjustment,
} from '../../../core/adjustments/extended';
import type { LayerId } from '../../../core/document/types';
import { previewAdjustmentParams, setAdjustmentParams } from '../../../state/actions/adjustments';
import { Fader } from '../../ui/Fader';
import { Knob } from '../../ui/Knob';

interface ExtendedControlsProps {
  layerId: LayerId;
  adjustment: ExtendedAdjustment;
  disabled: boolean;
}

const SPLIT_TONE_BANDS = [
  { label: 'Shadows', hue: 'shadowHue', amount: 'shadowAmount' },
  { label: 'Highlights', hue: 'highlightHue', amount: 'highlightAmount' },
] as const;

export function ExtendedControls({ layerId, adjustment, disabled }: ExtendedControlsProps) {
  if (adjustment.type !== 'splitTone') {
    const { type, params } = adjustment;
    const min = EXTENDED_AMOUNT_MIN[type];
    return (
      <div className="properties-panel__section extended-controls" data-testid={`${type}-controls`}>
        <Fader
          data-testid={`${type}-amount`}
          label="AMOUNT"
          value={params.amount}
          min={min}
          max={EXTENDED_AMOUNT_MAX}
          step={1}
          defaultValue={0}
          signed={min < 0}
          unit="%"
          length={140}
          previewLocally
          disabled={disabled}
          onChange={(amount) => previewAdjustmentParams(layerId, { amount })}
          onCommit={(amount) => setAdjustmentParams(layerId, { amount })}
        />
      </div>
    );
  }

  const { params } = adjustment;
  const defaults = defaultSplitToneParams();

  return SPLIT_TONE_BANDS.map(({ label, hue, amount }) => (
    <div key={label} className="properties-panel__section" role="group" aria-label={label}>
      <div className="properties-panel__section-title">{label}</div>
      <div className="split-tone-controls__row">
        <Knob
          data-testid={`splitTone-${hue}`}
          label="HUE"
          value={params[hue]}
          min={0}
          max={SPLIT_TONE_HUE_MAX}
          step={1}
          defaultValue={defaults[hue]}
          cyclic
          unit="°"
          previewLocally
          disabled={disabled}
          onChange={(value) => previewAdjustmentParams(layerId, { ...params, [hue]: value })}
          onCommit={(value) => setAdjustmentParams(layerId, { ...params, [hue]: value })}
        />
        <Fader
          data-testid={`splitTone-${amount}`}
          label="AMOUNT"
          value={params[amount]}
          min={0}
          max={EXTENDED_AMOUNT_MAX}
          step={1}
          defaultValue={defaults[amount]}
          unit="%"
          length={100}
          previewLocally
          disabled={disabled}
          onChange={(value) => previewAdjustmentParams(layerId, { ...params, [amount]: value })}
          onCommit={(value) => setAdjustmentParams(layerId, { ...params, [amount]: value })}
        />
      </div>
    </div>
  ));
}
