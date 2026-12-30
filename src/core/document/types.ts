import type { ExtendedAdjustment } from '../adjustments/extended';
import type { CurvesParams, ExposureParams, HslParams, LevelsParams } from '../adjustments/types';
import type { Timeline } from '../video/timeline';

export type LayerId = string; // nanoid-style, unique per document
export type BufferId = string;

export type BlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'difference'
  | 'exclusion';

/** `'pass-through'` is valid on groups only. */
export type GroupBlendMode = BlendMode | 'pass-through';

/** 8-bit alpha, document-sized. */
export interface LayerMask {
  buffer: BufferId;
  enabled: boolean;
}

interface LayerBase {
  id: LayerId;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number; // 0..1
  mask: LayerMask | null;
  /** True = clipped to the nearest unclipped sibling below (its base). */
  clipped: boolean;
}

/** Straight sRGB channels and alpha, all integer bytes in 0..255. */
export type TextColor = readonly [red: number, green: number, blue: number, alpha: number];

export interface TextBackgroundBox {
  color: TextColor;
  /** Uniform padding around the text, in document pixels. */
  padding: number;
}

export interface TextLayerData {
  /** Plain text, including line breaks. */
  text: string;
  fontFamily: string;
  /** Font size in document pixels. */
  fontSize: number;
  color: TextColor;
  alignment: 'left' | 'center' | 'right';
  background?: TextBackgroundBox;
}

export interface PixelLayerFraming {
  /** Original straight RGBA8 pixels and their intrinsic dimensions. */
  source: { buffer: BufferId; width: number; height: number };
  /** Crop rectangle in layer-local pixels, before document placement. */
  crop: Rect;
  /** Translation in layer-local pixels. */
  panX: number;
  panY: number;
  /** Positive scale relative to the original pixels. */
  zoom: number;
}

export interface PixelLayer extends LayerBase {
  kind: 'pixel';
  blendMode: BlendMode;
  /** RGBA8, straight (non-premultiplied) alpha in storage. */
  buffer: BufferId;
  width: number; // buffer size
  height: number;
  offsetX: number; // placement in document space
  offsetY: number;
  /** Editable source for titles. The pixel buffer holds the saved appearance. */
  text?: TextLayerData;
  /** Reversible photo framing. The pixel buffer holds the saved appearance. */
  framing?: PixelLayerFraming;
}

export type CoreAdjustmentParams =
  | { type: 'hsl'; params: HslParams }
  | { type: 'curves'; params: CurvesParams }
  | { type: 'levels'; params: LevelsParams }
  | { type: 'exposure'; params: ExposureParams };

export type AdjustmentParams = CoreAdjustmentParams | ExtendedAdjustment;

export interface AdjustmentLayer extends LayerBase {
  kind: 'adjustment';
  blendMode: BlendMode;
  adjustment: AdjustmentParams;
}

export interface GroupLayer extends LayerBase {
  kind: 'group';
  blendMode: GroupBlendMode; // default 'pass-through'
  /** Index 0 = bottom; groups nest at most 10 levels deep. */
  children: Layer[];
  collapsed: boolean; // UI only
}

export type Layer = PixelLayer | AdjustmentLayer | GroupLayer;

/** Document px, may be fractional. */
export interface Guide {
  id: string;
  axis: 'x' | 'y';
  position: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Pixel selection: one 8-bit coverage value per document pixel (`alpha.length === width * height`),
 * with `bounds` the tight rectangle around non-zero coverage.
 */
export interface Selection {
  width: number;
  height: number;
  alpha: Uint8Array;
  bounds: Rect;
}

export interface Document {
  id: string;
  name: string;
  width: number; // 1..16384
  height: number; // 1..16384
  ppi: number; // metadata only, default 72
  /** Root of the layer tree, index 0 = bottom. */
  layers: Layer[];
  /** Present when video editing is enabled for the document. */
  readonly timeline?: Timeline;
  activeLayerId: LayerId | null;
  /** Multi-select in the Layers panel (includes activeLayerId). */
  selectedLayerIds: LayerId[];
  selection: Selection | null;
  guides: Guide[];
  guidesLocked: boolean;
  colorSpace: 'srgb-8';
}
