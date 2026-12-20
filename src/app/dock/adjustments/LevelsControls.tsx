import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LevelsChannel, LevelsParams } from '../../../core/adjustments/types';
import { compositeLayers, type PixelBuffers } from '../../../core/compositing/reference';
import { flatten } from '../../../core/document/tree';
import type { Document, Layer, LayerId, LayerMask } from '../../../core/document/types';
import { previewAdjustmentParams, setAdjustmentParams } from '../../../state/actions/adjustments';
import { Fader } from '../../ui/Fader';

type Channel = keyof LevelsParams;
type LevelKey = keyof LevelsChannel;

const CHANNELS: readonly { key: Channel; short: string; label: string }[] = [
  { key: 'rgb', short: 'RGB', label: 'RGB master' },
  { key: 'r', short: 'R', label: 'Red channel' },
  { key: 'g', short: 'G', label: 'Green channel' },
  { key: 'b', short: 'B', label: 'Blue channel' },
];

const HISTOGRAM_BINS = 256;
const HISTOGRAM_HEIGHT = 80;
const HISTOGRAM_MAX_SAMPLE = 128;
const QUARTERS = [63.75, 127.5, 191.25];

function updateChannel(
  params: LevelsParams,
  channel: Channel,
  key: LevelKey,
  value: number,
): LevelsParams {
  const updated = { ...params[channel], [key]: value };
  return { ...params, [channel]: updated };
}

function emptyHistogram(): number[] {
  return Array.from({ length: HISTOGRAM_BINS }, () => 0);
}

/** Layer and pixel-array identity tokens: arrays are replaced, never mutated in place. */
let nextToken = 1;
const objectTokens = new WeakMap<object, number>();

function token(value: object | undefined): number {
  if (!value) return 0;
  const existing = objectTokens.get(value);
  if (existing !== undefined) return existing;
  const created = nextToken++;
  objectTokens.set(value, created);
  return created;
}

function histogramSignature(
  doc: Document,
  layerId: LayerId,
  below: readonly Layer[],
  buffers: PixelBuffers,
): string {
  const parts = [String(doc.width), String(doc.height), layerId];
  for (const layer of below) {
    parts.push(String(token(layer)));
    if (layer.kind === 'pixel') parts.push(String(token(buffers.get(layer.buffer))));
    if (layer.mask) parts.push(String(token(buffers.get(layer.mask.buffer))));
  }
  return parts.join(':');
}

function sampleRgba(
  source: Uint8ClampedArray | Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): Uint8ClampedArray {
  const output = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(sourceHeight - 1, Math.floor(((y + 0.5) * sourceHeight) / height));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(sourceWidth - 1, Math.floor(((x + 0.5) * sourceWidth) / width));
      const from = (sourceY * sourceWidth + sourceX) * 4;
      const to = (y * width + x) * 4;
      output[to] = source[from]!;
      output[to + 1] = source[from + 1]!;
      output[to + 2] = source[from + 2]!;
      output[to + 3] = source[from + 3]!;
    }
  }
  return output;
}

function sampleGrey(
  source: Uint8ClampedArray | Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): Uint8Array {
  const output = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(sourceHeight - 1, Math.floor(((y + 0.5) * sourceHeight) / height));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(sourceWidth - 1, Math.floor(((x + 0.5) * sourceWidth) / width));
      output[y * width + x] = source[sourceY * sourceWidth + sourceX]!;
    }
  }
  return output;
}

/**
 * Builds a nearest-neighbour sampled copy of the flat composite below the adjustment layer,
 * then bins Rec.709 luminance weighted by composite alpha. Group containers are omitted
 * because the current compositor is flat; their already-flattened children still contribute.
 * The histogram is an input probe, so it deliberately does not include the Levels layer itself
 * (and therefore stays stable while its own faders are dragged).
 */
function compositeLuminanceHistogram(
  doc: Document,
  buffers: PixelBuffers,
  below: readonly Layer[],
): number[] {
  if (below.length === 0) return emptyHistogram();
  try {
    const scale = Math.min(1, HISTOGRAM_MAX_SAMPLE / Math.max(doc.width, doc.height));
    const width = Math.max(1, Math.round(doc.width * scale));
    const height = Math.max(1, Math.round(doc.height * scale));
    const sampledBuffers = new Map<string, Uint8ClampedArray | Uint8Array>();
    let serial = 0;

    const sampledMask = (mask: LayerMask | null): LayerMask | null => {
      if (!mask) return null;
      const source = buffers.get(mask.buffer);
      if (!source || source.length !== doc.width * doc.height) return null;
      const id = `levels-histogram-${serial++}`;
      sampledBuffers.set(id, sampleGrey(source, doc.width, doc.height, width, height));
      return { buffer: id, enabled: mask.enabled };
    };

    const sampled: Layer[] = [];
    for (const layer of below) {
      if (layer.kind === 'group') continue;
      const mask = sampledMask(layer.mask);
      if (layer.kind === 'adjustment') {
        sampled.push({ ...layer, clipped: false, mask });
        continue;
      }
      const source = buffers.get(layer.buffer);
      if (!source || source.length !== layer.width * layer.height * 4) continue;
      const layerWidth = Math.max(1, Math.round(layer.width * scale));
      const layerHeight = Math.max(1, Math.round(layer.height * scale));
      const id = `levels-histogram-${serial++}`;
      sampledBuffers.set(
        id,
        sampleRgba(source, layer.width, layer.height, layerWidth, layerHeight),
      );
      sampled.push({
        ...layer,
        clipped: false,
        mask,
        buffer: id,
        width: layerWidth,
        height: layerHeight,
        offsetX: Math.round(layer.offsetX * scale),
        offsetY: Math.round(layer.offsetY * scale),
      });
    }

    const composite = compositeLayers(sampled, sampledBuffers, { width, height }).toStraightRgba8();
    const bins = emptyHistogram();
    for (let index = 0; index < composite.length; index += 4) {
      const alpha = composite[index + 3]! / 255;
      if (alpha === 0) continue;
      const luminance = Math.round(
        composite[index]! * 0.2126 +
          composite[index + 1]! * 0.7152 +
          composite[index + 2]! * 0.0722,
      );
      bins[luminance] = bins[luminance]! + alpha;
    }
    const peak = Math.max(0, ...bins);
    return peak === 0 ? bins : bins.map((count) => count / peak);
  } catch {
    // A malformed document must never make the properties panel unusable; the compositor
    // remains the place that surfaces document errors.
    return emptyHistogram();
  }
}

function histogramPath(bins: readonly number[]): string {
  let path = `M 0 ${HISTOGRAM_HEIGHT}`;
  for (let index = 0; index < HISTOGRAM_BINS; index++) {
    const value = Math.min(1, Math.max(0, bins[index] ?? 0));
    path += ` L ${index} ${HISTOGRAM_HEIGHT - value * (HISTOGRAM_HEIGHT - 1)}`;
  }
  return `${path} L ${HISTOGRAM_BINS - 1} ${HISTOGRAM_HEIGHT} Z`;
}

export interface LevelsControlsProps {
  layerId: LayerId;
  params: LevelsParams;
  disabled: boolean;
  doc: Document;
  buffers: PixelBuffers;
  /** Document-entry object version; pixel commits can leave `doc` itself referentially equal. */
  revision: object;
}

/**
 * Levels editor. The histogram is a nearest-neighbour sampled luminance probe of the
 * composite below this adjustment layer. Faders stream live previews and commit once on
 * release, exactly like the HSL and Exposure controls.
 */
export function LevelsControls({
  layerId,
  params,
  disabled,
  doc,
  buffers,
  revision,
}: LevelsControlsProps) {
  const [channel, setChannel] = useState<Channel>('rgb');
  const [histogram, setHistogram] = useState<number[]>(emptyHistogram);
  const histogramCache = useRef<{ key: string; bins: number[] } | null>(null);
  const values = params[channel];

  // The input composite is invariant while this Levels layer itself is previewed. Cache it by
  // the identities of the layers and pixel arrays below the layer, so live fader drags do not
  // resample and recompose the document once per frame. The layout effect still runs for every
  // document-entry revision, which is what pixel commits update when `doc` stays referentially equal.
  useLayoutEffect(() => {
    const ordered = flatten(doc.layers);
    const layerIndex = ordered.findIndex((layer) => layer.id === layerId);
    const below = layerIndex < 0 ? [] : ordered.slice(0, layerIndex);
    const key = histogramSignature(doc, layerId, below, buffers);
    if (histogramCache.current?.key === key) return;
    const bins = compositeLuminanceHistogram(doc, buffers, below);
    histogramCache.current = { key, bins };
    setHistogram(bins);
  }, [doc, buffers, layerId, revision]);
  const path = useMemo(() => histogramPath(histogram), [histogram]);

  const update = (key: LevelKey, value: number): LevelsParams =>
    updateChannel(params, channel, key, value);
  const preview = (key: LevelKey) => (value: number) => {
    previewAdjustmentParams(layerId, update(key, value));
  };
  const commit = (key: LevelKey) => (value: number) => {
    setAdjustmentParams(layerId, update(key, value));
  };

  return (
    <div className="properties-panel__section levels-controls" data-testid="levels-controls">
      <div className="properties-panel__section-title">LEVELS</div>
      <div className="adjustment-channels" role="group" aria-label="Levels channel">
        {CHANNELS.map((choice) => (
          <button
            key={choice.key}
            type="button"
            className="adjustment-channel"
            aria-label={choice.label}
            aria-pressed={choice.key === channel}
            disabled={disabled}
            onClick={() => setChannel(choice.key)}
          >
            {choice.short}
          </button>
        ))}
      </div>
      <div className="levels-controls__histogram" data-testid="levels-histogram">
        <svg
          className="levels-controls__histogram-graph"
          viewBox={`0 0 ${HISTOGRAM_BINS - 1} ${HISTOGRAM_HEIGHT}`}
          preserveAspectRatio="none"
          aria-label="Luminance histogram of the composite below this layer"
        >
          {QUARTERS.map((position) => (
            <line
              key={`v${position}`}
              className="levels-controls__histogram-grid"
              x1={position}
              y1={0}
              x2={position}
              y2={HISTOGRAM_HEIGHT}
            />
          ))}
          <line
            className="levels-controls__histogram-grid"
            x1={0}
            y1={HISTOGRAM_HEIGHT / 2}
            x2={HISTOGRAM_BINS - 1}
            y2={HISTOGRAM_HEIGHT / 2}
          />
          <path className="levels-controls__histogram-fill" d={path} />
        </svg>
        <span className="levels-controls__histogram-caption">HISTOGRAM // BELOW · LUMA</span>
      </div>
      <div className="levels-controls__faders" data-testid="levels-input-faders">
        <Fader
          data-testid="levels-in-black"
          label="INPUT BLACK"
          value={values.inBlack}
          min={0}
          max={255}
          step={1}
          defaultValue={0}
          length={128}
          previewLocally
          disabled={disabled}
          onChange={preview('inBlack')}
          onCommit={commit('inBlack')}
        />
        <Fader
          data-testid="levels-gamma"
          label="GAMMA"
          value={values.gamma}
          min={0.1}
          max={9.99}
          step={0.01}
          defaultValue={1}
          length={128}
          previewLocally
          disabled={disabled}
          onChange={preview('gamma')}
          onCommit={commit('gamma')}
        />
        <Fader
          data-testid="levels-in-white"
          label="INPUT WHITE"
          value={values.inWhite}
          min={0}
          max={255}
          step={1}
          defaultValue={255}
          length={128}
          previewLocally
          disabled={disabled}
          onChange={preview('inWhite')}
          onCommit={commit('inWhite')}
        />
      </div>
      <div className="levels-controls__output-title">OUTPUT</div>
      <div className="levels-controls__faders" data-testid="levels-output-faders">
        <Fader
          data-testid="levels-out-black"
          label="OUTPUT BLACK"
          value={values.outBlack}
          min={0}
          max={255}
          step={1}
          defaultValue={0}
          length={128}
          previewLocally
          disabled={disabled}
          onChange={preview('outBlack')}
          onCommit={commit('outBlack')}
        />
        <Fader
          data-testid="levels-out-white"
          label="OUTPUT WHITE"
          value={values.outWhite}
          min={0}
          max={255}
          step={1}
          defaultValue={255}
          length={128}
          previewLocally
          disabled={disabled}
          onChange={preview('outWhite')}
          onCommit={commit('outWhite')}
        />
      </div>
    </div>
  );
}
