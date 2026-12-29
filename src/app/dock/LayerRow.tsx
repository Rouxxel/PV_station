import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { MAX_GROUP_DEPTH } from '../../core/document/ops';
import type { AdjustmentLayer, Layer, PixelLayer } from '../../core/document/types';
import { CHECKER_DARK, CHECKER_LIGHT } from '../../render/renderer';
import { toggleClippingMask } from '../../state/actions/clipping';
import { setGroupCollapsed } from '../../state/actions/groups';
import { normalizeLayerName, selectLayer, setLocked, setVisible } from '../../state/actions/layers';
import {
  setPaintTarget,
  toggleMaskEnabled,
  toggleMaskView,
  useMaskUiEntry,
} from '../../state/actions/masks';
import { useAppStore } from '../../state/store';

/** Thumbnail box side in CSS px (AESTHETICS §5.9). */
export const THUMB_SIZE = 20;
/** Checkerboard cell in CSS px behind thumbnails. */
const THUMB_CHECKER = 4;
/** At most this many samples per axis are averaged into one thumbnail pixel. */
const MAX_SAMPLES = 4;

const BLEND_SHORT: Record<string, string> = {
  normal: 'NORMAL',
  'pass-through': 'PASS',
  multiply: 'MULTIPLY',
  screen: 'SCREEN',
  overlay: 'OVERLAY',
  'soft-light': 'SOFT LT',
  'hard-light': 'HARD LT',
  darken: 'DARKEN',
  lighten: 'LIGHTEN',
  'color-dodge': 'DODGE',
  'color-burn': 'BURN',
  difference: 'DIFF',
  exclusion: 'EXCL',
};

/** `MULTIPLY 80 %`-style hint, or null when the layer is at its default blend and 100 %. */
export function blendHint(layer: Layer): { blend: string; opacity: string } | null {
  const defaultBlend = layer.kind === 'group' ? 'pass-through' : 'normal';
  const opacity = Math.round(layer.opacity * 100);
  if (layer.blendMode === defaultBlend && opacity === 100) return null;
  return {
    blend: BLEND_SHORT[layer.blendMode] ?? layer.blendMode.toUpperCase(),
    opacity: `${opacity}`,
  };
}

/**
 * Draws the layer, placed in document space and fitted into the thumbnail box, over the neutral
 * checkerboard. A cheap CPU downscale: each thumbnail pixel averages a few strided samples of the
 * straight-alpha RGBA buffer, composited over the checker.
 */
export function drawThumbnail(
  canvas: HTMLCanvasElement,
  layer: PixelLayer,
  pixels: Uint8ClampedArray | Uint8Array | undefined,
  docWidth: number,
  docHeight: number,
  dpr: number,
): void {
  const side = Math.max(1, Math.round(THUMB_SIZE * dpr));
  if (canvas.width !== side) canvas.width = side;
  if (canvas.height !== side) canvas.height = side;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const scale = Math.min(side / docWidth, side / docHeight);
  const w = Math.max(1, Math.round(docWidth * scale));
  const h = Math.max(1, Math.round(docHeight * scale));
  const x0 = Math.floor((side - w) / 2);
  const y0 = Math.floor((side - h) / 2);
  const cell = Math.max(1, Math.round(THUMB_CHECKER * dpr));
  const out = ctx.createImageData(w, h);
  const data = out.data;
  const valid = pixels !== undefined && pixels.length === layer.width * layer.height * 4;
  const step = docWidth / w; // doc px per thumbnail px (x); y uses docHeight / h
  const stepY = docHeight / h;
  const samplesX = Math.min(MAX_SAMPLES, Math.max(1, Math.floor(step)));
  const samplesY = Math.min(MAX_SAMPLES, Math.max(1, Math.floor(stepY)));
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      if (valid) {
        for (let sy = 0; sy < samplesY; sy++) {
          const ly = Math.floor((ty + (sy + 0.5) / samplesY) * stepY) - layer.offsetY;
          if (ly < 0 || ly >= layer.height) continue;
          for (let sx = 0; sx < samplesX; sx++) {
            const lx = Math.floor((tx + (sx + 0.5) / samplesX) * step) - layer.offsetX;
            if (lx < 0 || lx >= layer.width) continue;
            const i = (ly * layer.width + lx) * 4;
            const alpha = pixels[i + 3]!;
            r += pixels[i]! * alpha;
            g += pixels[i + 1]! * alpha;
            b += pixels[i + 2]! * alpha;
            a += alpha;
          }
        }
      }
      const count = samplesX * samplesY;
      const coverage = a / (255 * count);
      const checker =
        (Math.floor((x0 + tx) / cell) + Math.floor((y0 + ty) / cell)) % 2 === 0
          ? CHECKER_LIGHT
          : CHECKER_DARK;
      const o = (ty * w + tx) * 4;
      const back = checker * (1 - coverage);
      data[o] = Math.round((a > 0 ? r / a : 0) * coverage + back);
      data[o + 1] = Math.round((a > 0 ? g / a : 0) * coverage + back);
      data[o + 2] = Math.round((a > 0 ? b / a : 0) * coverage + back);
      data[o + 3] = 255;
    }
  }
  ctx.clearRect(0, 0, side, side);
  ctx.putImageData(out, x0, y0);
}

/**
 * Draws a document-sized 8-bit mask fitted into the thumbnail box as opaque greyscale (each
 * thumbnail pixel averages a few strided samples), on the checkerboard outside the document's
 * aspect box.
 */
export function drawMaskThumbnail(
  canvas: HTMLCanvasElement,
  pixels: Uint8ClampedArray | Uint8Array | undefined,
  docWidth: number,
  docHeight: number,
  dpr: number,
): void {
  const side = Math.max(1, Math.round(THUMB_SIZE * dpr));
  if (canvas.width !== side) canvas.width = side;
  if (canvas.height !== side) canvas.height = side;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const scale = Math.min(side / docWidth, side / docHeight);
  const w = Math.max(1, Math.round(docWidth * scale));
  const h = Math.max(1, Math.round(docHeight * scale));
  const x0 = Math.floor((side - w) / 2);
  const y0 = Math.floor((side - h) / 2);
  const out = ctx.createImageData(w, h);
  const data = out.data;
  const valid = pixels !== undefined && pixels.length === docWidth * docHeight;
  const stepX = docWidth / w;
  const stepY = docHeight / h;
  const samplesX = Math.min(MAX_SAMPLES, Math.max(1, Math.floor(stepX)));
  const samplesY = Math.min(MAX_SAMPLES, Math.max(1, Math.floor(stepY)));
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      let sum = 0;
      if (valid) {
        for (let sy = 0; sy < samplesY; sy++) {
          const y = Math.min(docHeight - 1, Math.floor((ty + (sy + 0.5) / samplesY) * stepY));
          for (let sx = 0; sx < samplesX; sx++) {
            const x = Math.min(docWidth - 1, Math.floor((tx + (sx + 0.5) / samplesX) * stepX));
            sum += pixels[y * docWidth + x]!;
          }
        }
      }
      const v = Math.round(sum / (samplesX * samplesY));
      const o = (ty * w + tx) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  // Outside the aspect box: the same neutral checker as layer thumbnails.
  const cell = Math.max(1, Math.round(THUMB_CHECKER * dpr));
  for (let y = 0; y < side; y += cell) {
    for (let x = 0; x < side; x += cell) {
      const light = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0;
      ctx.fillStyle = light
        ? `rgb(${CHECKER_LIGHT},${CHECKER_LIGHT},${CHECKER_LIGHT})`
        : `rgb(${CHECKER_DARK},${CHECKER_DARK},${CHECKER_DARK})`;
      ctx.fillRect(x, y, cell, cell);
    }
  }
  ctx.putImageData(out, x0, y0);
}

function MaskThumbnail({
  pixels,
  docWidth,
  docHeight,
}: {
  pixels: Uint8ClampedArray | Uint8Array | undefined;
  docWidth: number;
  docHeight: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    drawMaskThumbnail(canvas, pixels, docWidth, docHeight, window.devicePixelRatio || 1);
  }, [pixels, docWidth, docHeight]);
  return <canvas ref={ref} className="layer-row__thumb" aria-hidden="true" />;
}

/** Disabled mask indicator: a cross in the fault colour over the mask thumbnail. */
function DisabledCross() {
  return (
    <svg
      className="layer-row__mask-off"
      width="20"
      height="20"
      viewBox="0 0 20 20"
      aria-hidden="true"
    >
      <path d="M2 2l16 16M18 2l-16 16" />
    </svg>
  );
}

interface ThumbnailProps {
  layer: PixelLayer;
  pixels: Uint8ClampedArray | Uint8Array | undefined;
  docWidth: number;
  docHeight: number;
}

function Thumbnail({ layer, pixels, docWidth, docHeight }: ThumbnailProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  // Buffers are replaced, never mutated, so the array identity and placement decide redraws.
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    drawThumbnail(canvas, layer, pixels, docWidth, docHeight, window.devicePixelRatio || 1);
  }, [layer, pixels, docWidth, docHeight]);
  return <canvas ref={ref} className="layer-row__thumb" aria-hidden="true" />;
}

/** 16px monoline glyphs (square caps, mitred joins) for rows without a pixel thumbnail. */
function KindGlyph({ layer }: { layer: Exclude<Layer, PixelLayer> }) {
  let path: string;
  if (layer.kind === 'group') {
    path = 'M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z';
  } else {
    path = adjustmentPath(layer);
  }
  return (
    <span className="layer-row__glyph" data-kind={layer.kind} aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 16 16">
        <path d={path} />
      </svg>
    </span>
  );
}

function adjustmentPath(layer: AdjustmentLayer): string {
  switch (layer.adjustment.type) {
    case 'curves':
      return 'M2.5 13.5c4 0 3-11 11-11M2.5 2.5v11h11';
    case 'levels':
      return 'M3.5 13.5v-4M6.5 13.5v-8M9.5 13.5v-10M12.5 13.5v-6';
    case 'hsl':
      return 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 2.5v11M2.5 8h11';
    case 'exposure':
      return 'M2.5 5.5h4M4.5 3.5v4M9.5 10.5h4M2.5 13.5l11-11';
    default:
      return 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 2.5v11';
  }
}

function EyeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 8l3-3.5h7l3 3.5-3 3.5h-7z" />
      <path d="M6.5 6.5h3v3h-3z" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 7.5h9v6h-9z" />
      <path d="M5.5 7.5v-3h5v3" />
    </svg>
  );
}

/** Group collapse glyph: right while collapsed, down while expanded. */
function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d={collapsed ? 'M6 4l4 4-4 4' : 'M4 6l4 4 4-4'} />
    </svg>
  );
}

/** Clipping glyph: a small down-right arrow in the row's monoline icon style. */
function ClipGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 2.5l7 7M4.5 9.5h5v-5" />
    </svg>
  );
}

export function DuplicateIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 5.5h8v8h-8z" />
      <path d="M5.5 2.5h8v8" />
    </svg>
  );
}

export function TrashIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.5h11M6 4.5v-2h4v2M3.5 4.5l1 9h7l1-9" />
    </svg>
  );
}

function GroupActionIcon({ disband }: { disband: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.5h4l1.5 1.5h5.5v7.5h-11zM6 10h4" />
      {disband ? null : <path d="M8 8v4" />}
    </svg>
  );
}

export type LayerRowAction = 'delete' | 'duplicate' | 'group' | 'ungroup';

export interface LayerRowProps {
  layer: Layer;
  depth: number;
  active: boolean;
  selected: boolean;
  editing: boolean;
  /** Part of the rows being dragged (1px accent outline, AESTHETICS §7.2). */
  dragging?: boolean;
  /** A drag is poised to drop inside this group. */
  dropInside?: boolean;
  /** A drag is poised to wrap this row and the dragged layer in a new group. */
  dropGroup?: boolean;
  docWidth: number;
  docHeight: number;
  docId: string;
  canDelete: boolean;
  onAction(action: LayerRowAction, layer: Layer): void;
  onSelect(event: MouseEvent, layer: Layer): void;
  onStartRename(layerId: Layer['id']): void;
  /** `name` is null when the edit was cancelled. Returns false to keep editing (rejected). */
  onFinishRename(layer: Layer, name: string | null): boolean;
}

/**
 * One Layers-panel row: eye, thumbnail or kind glyph, mask thumbnail, name (inline rename),
 * hints and lock.
 */
export const LayerRow = memo(function LayerRow(props: LayerRowProps) {
  const { layer, depth, active, selected, editing, docWidth, docHeight, docId } = props;
  const hint = blendHint(layer);
  const isGroup = layer.kind === 'group';
  const bufferId = layer.kind === 'pixel' ? layer.buffer : null;
  const mask = layer.mask;
  const pixels = useAppStore((state) =>
    bufferId === null ? undefined : state.bufferStore.get(bufferId),
  );
  const maskPixels = useAppStore((state) =>
    mask ? state.bufferStore.get(mask.buffer) : undefined,
  );
  const maskUi = useMaskUiEntry(active && mask ? docId : null);
  const ownUi = maskUi?.layerId === layer.id ? maskUi : null;
  const target = ownUi?.target ?? 'layer';
  // The target outline only means something when there is a choice (a mask) on the active row.
  const layerTargeted = active && mask !== null && target === 'layer';
  const maskTargeted = active && mask !== null && target === 'mask';

  /** Layer thumbnail: plain click targets the layer (the row handles selection). */
  const onLayerThumbDown = (event: MouseEvent) => {
    if (event.button !== 0 || editing || !mask) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    // Runs before the row selects the layer; the target applies once the layer is active.
    if (active) setPaintTarget('layer');
    else queueMicrotask(() => setPaintTarget('layer'));
  };

  /** Mask thumbnail: click targets the mask, Alt-click shows it alone, Shift-click disables it. */
  const onMaskThumbDown = (event: MouseEvent) => {
    if (event.button !== 0 || editing || !mask) return;
    if (event.shiftKey) {
      event.stopPropagation();
      toggleMaskEnabled(layer.id);
      return;
    }
    if (event.altKey) {
      event.stopPropagation();
      selectLayer(layer.id);
      toggleMaskView();
      return;
    }
    if (event.ctrlKey || event.metaKey) return;
    if (active) setPaintTarget('mask');
    else queueMicrotask(() => setPaintTarget('mask'));
  };

  return (
    <div
      role="option"
      id={`layer-row-${layer.id}`}
      className="layer-row"
      aria-selected={selected}
      data-layer-id={layer.id}
      data-active={active ? '' : undefined}
      data-selected={selected ? '' : undefined}
      data-hidden={layer.visible ? undefined : ''}
      data-locked={layer.locked ? '' : undefined}
      data-kind={layer.kind}
      data-clipped={layer.clipped ? '' : undefined}
      data-dragging={props.dragging ? '' : undefined}
      data-drop-inside={props.dropInside ? '' : undefined}
      data-drop-group={props.dropGroup ? '' : undefined}
      onMouseDown={(event) => {
        if (event.button !== 0 || editing) return;
        props.onSelect(event, layer);
      }}
    >
      <button
        type="button"
        className="layer-row__eye"
        tabIndex={-1}
        aria-label={layer.visible ? 'Hide layer' : 'Show layer'}
        aria-pressed={layer.visible}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={() => setVisible(layer.id, !layer.visible)}
      >
        {layer.visible ? <EyeIcon /> : null}
      </button>
      <span
        className="layer-row__indent"
        style={{
          width: depth * 12 + (layer.kind === 'group' ? 12 : 0) + (layer.clipped ? 12 : 0),
        }}
      >
        {layer.clipped ? (
          <span className="layer-row__clip-slot" aria-hidden="true">
            <ClipGlyph />
          </span>
        ) : null}
        {layer.kind === 'group' ? (
          <span className="layer-row__chevron-slot">
            <button
              type="button"
              className="layer-row__chevron"
              tabIndex={-1}
              aria-label={layer.collapsed ? 'Expand group' : 'Collapse group'}
              aria-expanded={!layer.collapsed}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={() => setGroupCollapsed(layer.id, !layer.collapsed)}
            >
              <ChevronIcon collapsed={layer.collapsed} />
            </button>
          </span>
        ) : null}
      </span>
      <span
        className="layer-row__visual"
        data-part="layer"
        data-targeted={layerTargeted ? '' : undefined}
        onMouseDown={onLayerThumbDown}
      >
        {layer.kind === 'pixel' ? (
          <Thumbnail layer={layer} pixels={pixels} docWidth={docWidth} docHeight={docHeight} />
        ) : (
          <KindGlyph layer={layer} />
        )}
      </span>
      {mask ? (
        <span
          className="layer-row__visual layer-row__mask"
          data-part="mask"
          data-targeted={maskTargeted ? '' : undefined}
          data-disabled={mask.enabled ? undefined : ''}
          data-mask-view={ownUi?.maskView ? '' : undefined}
          title="Layer mask"
          onMouseDown={onMaskThumbDown}
        >
          <MaskThumbnail pixels={maskPixels} docWidth={docWidth} docHeight={docHeight} />
          {mask.enabled ? null : <DisabledCross />}
        </span>
      ) : null}
      {editing ? (
        <RenameField layer={layer} onFinish={(name) => props.onFinishRename(layer, name)} />
      ) : (
        <span
          className="layer-row__name"
          title={layer.name}
          onDoubleClick={() => props.onStartRename(layer.id)}
        >
          {layer.name}
        </span>
      )}
      {hint ? (
        <span className="layer-row__hint" data-value>
          {hint.blend} {hint.opacity}
          <span className="layer-row__unit">{'\u2009'}%</span>
        </span>
      ) : null}
      {!editing && !layer.locked ? (
        <div className="layer-row__actions" onMouseDown={(event) => event.stopPropagation()}>
          {props.canDelete ? (
            <button
              type="button"
              className="layer-row__action"
              aria-label={`Delete ${layer.name}`}
              title="Delete layer"
              onClick={() => props.onAction('delete', layer)}
            >
              <TrashIcon />
            </button>
          ) : null}
          <button
            type="button"
            className="layer-row__action"
            aria-label={`Duplicate ${layer.name}`}
            title="Duplicate layer"
            onClick={() => props.onAction('duplicate', layer)}
          >
            <DuplicateIcon />
          </button>
          {isGroup || depth < MAX_GROUP_DEPTH ? (
            <button
              type="button"
              className="layer-row__action"
              aria-label={isGroup ? `Disband ${layer.name}` : `Create group around ${layer.name}`}
              title={isGroup ? 'Disband group' : 'Create group'}
              onClick={() => props.onAction(isGroup ? 'ungroup' : 'group', layer)}
            >
              <GroupActionIcon disband={isGroup} />
            </button>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        className="layer-row__lock"
        tabIndex={-1}
        aria-label={layer.locked ? 'Unlock layer' : 'Lock layer'}
        aria-pressed={layer.locked}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={() => setLocked(layer.id, !layer.locked)}
      >
        <LockIcon />
      </button>
      <span
        className="layer-row__clip-boundary"
        aria-hidden="true"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.altKey || editing) return;
          event.preventDefault();
          event.stopPropagation();
          toggleClippingMask(layer.id);
        }}
        onMouseDown={(event) => {
          if (event.button !== 0 || !event.altKey || editing) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      />
    </div>
  );
});

function RenameField({
  layer,
  onFinish,
}: {
  layer: Layer;
  onFinish(name: string | null): boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(layer.name);
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);

  // Select synchronously: the next keystroke must replace the whole name.
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (name: string | null) => {
    if (done.current) return;
    // Marked first: finishing moves focus away, and the resulting blur must not finish again.
    done.current = true;
    if (!onFinish(name)) {
      done.current = false;
      setInvalid(true);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(null);
    }
  };

  return (
    <input
      ref={ref}
      className="layer-row__rename"
      aria-label="Layer name"
      aria-invalid={invalid || undefined}
      value={value}
      spellCheck={false}
      onChange={(event) => {
        setValue(event.target.value);
        if (invalid && normalizeLayerName(event.target.value) !== null) setInvalid(false);
      }}
      onKeyDown={onKeyDown}
      onMouseDown={(event) => event.stopPropagation()}
      onBlur={() => {
        // Leaving the field commits a valid name and drops an empty one.
        finish(normalizeLayerName(value) === null ? null : value);
      }}
    />
  );
}
