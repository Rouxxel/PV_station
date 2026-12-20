import type { ExposureParams } from '../../../core/adjustments/types';
import type { LayerId } from '../../../core/document/types';
import { previewAdjustmentParams, setAdjustmentParams } from '../../../state/actions/adjustments';
import { Fader } from '../../ui/Fader';

export interface ExposureControlsProps {
  layerId: LayerId;
  params: ExposureParams;
  disabled: boolean;
}

/** Exposure adjustment controls: linear EV, offset and gamma faders with editable readouts. */
export function ExposureControls({ layerId, params, disabled }: ExposureControlsProps) {
  const update = (key: keyof ExposureParams, value: number): ExposureParams => ({
    ...params,
    [key]: value,
  });
  const preview = (key: keyof ExposureParams) => (value: number) => {
    previewAdjustmentParams(layerId, update(key, value));
  };
  const commit = (key: keyof ExposureParams) => (value: number) => {
    setAdjustmentParams(layerId, update(key, value));
  };

  return (
    <div className="properties-panel__section exposure-controls" data-testid="exposure-controls">
      <div className="properties-panel__section-title">EXPOSURE</div>
      <Fader
        data-testid="exposure-exposure"
        label="EXPOSURE"
        value={params.exposure}
        min={-20}
        max={20}
        step={0.1}
        defaultValue={0}
        signed
        unit="EV"
        length={140}
        previewLocally
        disabled={disabled}
        onChange={preview('exposure')}
        onCommit={commit('exposure')}
      />
      <Fader
        data-testid="exposure-offset"
        label="OFFSET"
        value={params.offset}
        min={-0.5}
        max={0.5}
        step={0.001}
        defaultValue={0}
        signed
        length={140}
        previewLocally
        disabled={disabled}
        onChange={preview('offset')}
        onCommit={commit('offset')}
      />
      <Fader
        data-testid="exposure-gamma"
        label="GAMMA"
        value={params.gamma}
        min={0.01}
        max={9.99}
        step={0.01}
        defaultValue={1}
        length={140}
        previewLocally
        disabled={disabled}
        onChange={preview('gamma')}
        onCommit={commit('gamma')}
      />
    </div>
  );
}
