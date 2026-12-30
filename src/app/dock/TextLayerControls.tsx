import { useEffect, useId, useState, type FormEvent } from 'react';
import { MAX_DOCUMENT_SIZE } from '../../core/document/ops';
import type { LayerId, TextColor, TextLayerData } from '../../core/document/types';
import { isTextFontAvailable, TEXT_FALLBACK_FAMILY } from '../../io/textRasterizer';
import { updateTextLayer } from '../../state/actions/textLayers';
import { Button } from '../ui/Button';

interface TextLayerControlsProps {
  layerId: LayerId;
  source: TextLayerData;
  disabled: boolean;
}

function colorValue(color: TextColor): string {
  return (
    '#' +
    color
      .slice(0, 3)
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')
  );
}

function readColor(value: string, alpha: number): TextColor {
  return [
    parseInt(value.slice(1, 3), 16),
    parseInt(value.slice(3, 5), 16),
    parseInt(value.slice(5, 7), 16),
    alpha,
  ];
}

export function TextLayerControls({ layerId, source, disabled }: TextLayerControlsProps) {
  const fontStatusId = useId();
  const [original, setOriginal] = useState(source);
  const [draft, setDraft] = useState(source);
  const [missingFamily, setMissingFamily] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (source !== original) {
    setOriginal(source);
    setDraft(source);
    setFailed(false);
  }

  const family = source.fontFamily;
  const fontMissing = missingFamily === family;
  useEffect(() => {
    const job = new AbortController();
    void isTextFontAvailable(family, job.signal).then(
      (available) => {
        if (!job.signal.aborted) setMissingFamily(available ? null : family);
      },
      () => {
        if (!job.signal.aborted) setMissingFamily(family);
      },
    );
    return () => job.abort();
  }, [family]);

  const ready = !disabled && !pending && draft !== source && draft.fontFamily.trim() !== '';

  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready) return;
    const next = { ...draft, fontFamily: draft.fontFamily.trim() };
    if (JSON.stringify(next) === JSON.stringify(source)) {
      setDraft(source);
      return;
    }
    setPending(true);
    setFailed(false);
    try {
      setFailed(!(await updateTextLayer(layerId, next)));
    } finally {
      setPending(false);
    }
  }

  const background = draft.background;
  return (
    <form className="properties-panel__section text-controls" onSubmit={apply}>
      <fieldset
        className="text-controls__fields"
        disabled={disabled || pending}
        aria-label="Text styles"
      >
        <label>
          Text
          <textarea
            rows={3}
            value={draft.text}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })}
          />
        </label>
        <label>
          Font family
          <input
            type="text"
            required
            value={draft.fontFamily}
            aria-describedby={fontMissing ? fontStatusId : undefined}
            onChange={(event) => setDraft({ ...draft, fontFamily: event.target.value })}
          />
        </label>
        <div className="text-controls__row">
          <label>
            Size (px)
            <input
              type="number"
              required
              min={1}
              max={MAX_DOCUMENT_SIZE}
              step="any"
              value={Number.isNaN(draft.fontSize) ? '' : draft.fontSize}
              onChange={(event) =>
                setDraft({ ...draft, fontSize: event.currentTarget.valueAsNumber })
              }
            />
          </label>
          <label>
            Alignment
            <select
              value={draft.alignment}
              onChange={(event) =>
                setDraft({ ...draft, alignment: event.target.value as TextLayerData['alignment'] })
              }
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>
          </label>
          <label>
            Text color
            <input
              type="color"
              value={colorValue(draft.color)}
              onChange={(event) =>
                setDraft({ ...draft, color: readColor(event.target.value, draft.color[3]) })
              }
            />
          </label>
        </div>
        <label className="text-controls__toggle">
          <input
            type="checkbox"
            checked={background !== undefined}
            onChange={(event) =>
              setDraft({
                ...draft,
                background: event.target.checked
                  ? { color: [255, 255, 255, 255], padding: 4 }
                  : undefined,
              })
            }
          />
          Background box
        </label>
        {background && (
          <div className="text-controls__row">
            <label>
              Background color
              <input
                type="color"
                value={colorValue(background.color)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    background: {
                      ...background,
                      color: readColor(event.target.value, background.color[3]),
                    },
                  })
                }
              />
            </label>
            <label>
              Padding (px)
              <input
                type="number"
                required
                min={0}
                max={MAX_DOCUMENT_SIZE}
                step="any"
                value={Number.isNaN(background.padding) ? '' : background.padding}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    background: { ...background, padding: event.currentTarget.valueAsNumber },
                  })
                }
              />
            </label>
          </div>
        )}
      </fieldset>
      {fontMissing && (
        <p className="text-controls__status" id={fontStatusId} role="status">
          Missing font: {family}. Edits use {TEXT_FALLBACK_FAMILY}.
        </p>
      )}
      {failed && (
        <p className="text-controls__status" role="alert">
          Could not apply the text changes.
        </p>
      )}
      <Button type="submit" className="text-controls__apply" aria-disabled={!ready}>
        {pending ? 'Applying...' : 'Apply Text Changes'}
      </Button>
      <p className="text-controls__hint">
        For direct pixel edits, choose Layer &gt; Rasterize Text.
      </p>
    </form>
  );
}
