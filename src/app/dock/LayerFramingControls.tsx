import { useMemo, useState, type FormEvent } from 'react';
import type { PixelLayer } from '../../core/document/types';
import {
  applyLayerFrame,
  bakeLayerFrame,
  DEFAULT_LAYER_FRAME,
  layerFrameSettings,
  sameLayerFrame,
} from '../../state/actions/layerFraming';
import { Button } from '../ui/Button';

const SLICE_FIELDS = [
  ['left', 'Crop left (px)', 'width'],
  ['right', 'Crop right (px)', 'width'],
  ['top', 'Crop top (px)', 'height'],
  ['bottom', 'Crop bottom (px)', 'height'],
] as const;

const PAN_FIELDS = [
  ['panX', 'Pan X (px)', 'width'],
  ['panY', 'Pan Y (px)', 'height'],
] as const;

export function LayerFramingControls({ layer }: { layer: PixelLayer }) {
  const { width, height } = layer.framing?.source ?? layer;
  const settings = useMemo(() => layerFrameSettings(layer), [layer]);
  const [committed, setCommitted] = useState(settings);
  const [draft, setDraft] = useState(settings);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!sameLayerFrame(settings, committed)) {
    setCommitted(settings);
    setDraft(settings);
    setFailed(false);
  }

  const sourceSize = { width, height };
  const unchanged = sameLayerFrame(draft, settings);
  const wasReset = sameLayerFrame(settings, DEFAULT_LAYER_FRAME);
  const disabled = layer.locked || pending;

  async function apply(reset = false) {
    if (disabled) return;
    if (reset) setDraft(DEFAULT_LAYER_FRAME);
    if (reset ? wasReset : unchanged) return;
    setPending(true);
    setFailed(false);
    try {
      setFailed(!(await applyLayerFrame(layer.id, reset ? DEFAULT_LAYER_FRAME : draft)));
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void apply();
  }

  return (
    <form
      className="properties-panel__section layer-framing"
      aria-label="Layer framing"
      aria-busy={pending}
      onSubmit={submit}
    >
      <fieldset className="layer-framing__fields" disabled={disabled} aria-label="Crop and reframe">
        {SLICE_FIELDS.map(([key, label, axis]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min={0}
              max={sourceSize[axis] - 1}
              required
              value={Number.isNaN(draft[key]) ? '' : draft[key]}
              onChange={(event) => setDraft({ ...draft, [key]: event.currentTarget.valueAsNumber })}
            />
          </label>
        ))}
        {PAN_FIELDS.map(([key, label, axis]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min={-sourceSize[axis]}
              max={sourceSize[axis]}
              step="any"
              required
              value={Number.isNaN(draft[key]) ? '' : draft[key]}
              onChange={(event) => setDraft({ ...draft, [key]: event.currentTarget.valueAsNumber })}
            />
          </label>
        ))}
        <label>
          Zoom (%)
          <input
            type="number"
            min={1}
            max={10000}
            step="any"
            required
            value={Number.isNaN(draft.zoom) ? '' : Number((draft.zoom * 100).toFixed(6))}
            onChange={(event) =>
              setDraft({ ...draft, zoom: event.currentTarget.valueAsNumber / 100 })
            }
          />
        </label>
      </fieldset>
      {failed && (
        <p className="layer-framing__error" role="alert">
          Could not apply the frame. Keep at least one pixel between opposite crop edges.
        </p>
      )}
      <div className="layer-framing__actions">
        <Button type="submit" disabled={disabled || unchanged}>
          {pending ? 'Applying…' : 'Apply Frame'}
        </Button>
        <Button
          type="button"
          disabled={disabled || (wasReset && unchanged)}
          onClick={() => void apply(true)}
        >
          Reset
        </Button>
        {layer.framing && (
          <Button type="button" disabled={disabled} onClick={() => bakeLayerFrame(layer.id)}>
            Bake Frame
          </Button>
        )}
      </div>
      {layer.framing && (
        <p className="layer-framing__hint">Bake the frame to edit its pixels directly.</p>
      )}
    </form>
  );
}
