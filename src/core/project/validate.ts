// Structural validation of a parsed `.pvs` manifest. Nothing from a project file reaches the
// document model before it passes here: unknown fields are tolerated (and dropped), wrong types,
// unknown enum values and non-finite or out-of-range numbers are rejected with a typed error.

import { readExtendedAdjustment } from '../adjustments/extended';
import type {
  CurvePoint,
  CurvesParams,
  ExposureParams,
  HslParams,
  HslRange,
  HslRangeName,
  LevelsChannel,
  LevelsParams,
} from '../adjustments/types';
import { MAX_DOCUMENT_SIZE, MIN_DOCUMENT_SIZE, validateInvariants } from '../document/ops';
import type {
  AdjustmentParams,
  BlendMode,
  BufferId,
  Document,
  GroupBlendMode,
  Guide,
  Layer,
  LayerMask,
  PixelLayerFraming,
  TextColor,
  TextLayerData,
} from '../document/types';

export const PROJECT_FORMAT = 'pvs';
export const PROJECT_FORMAT_VERSION = 1;

export type ProjectFormatErrorCode =
  | 'NOT_A_ZIP'
  | 'MISSING_MANIFEST'
  | 'BAD_MANIFEST'
  | 'UNSUPPORTED_VERSION'
  | 'MISSING_BUFFER'
  | 'BAD_BUFFER'
  | 'BUFFER_SIZE_MISMATCH'
  | 'INVARIANT_VIOLATION';

/** Every failure to read (or write) a project file carries one of these codes. */
export class ProjectFormatError extends Error {
  readonly code: ProjectFormatErrorCode;

  constructor(code: ProjectFormatErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectFormatError';
    this.code = code;
  }
}

export type BufferKind = 'rgba8' | 'alpha8';

export interface BufferEntry {
  /** ZIP entry name, e.g. `buffers/<BufferId>.png`. */
  path: string;
  kind: BufferKind;
  width: number;
  height: number;
}

/** The document as stored in the manifest: everything except pixel data. */
export type ManifestDocument = Omit<Document, 'selection'>;

export interface Manifest {
  format: typeof PROJECT_FORMAT;
  version: typeof PROJECT_FORMAT_VERSION;
  app: string;
  document: ManifestDocument;
  buffers: Record<BufferId, BufferEntry>;
}

// Records keyed by the union make the compiler flag a missing member when a type grows.
const BLEND_MODES: Record<BlendMode, true> = {
  normal: true,
  multiply: true,
  screen: true,
  overlay: true,
  'soft-light': true,
  'hard-light': true,
  darken: true,
  lighten: true,
  'color-dodge': true,
  'color-burn': true,
  difference: true,
  exclusion: true,
};
const GROUP_BLEND_MODES: Record<GroupBlendMode, true> = { ...BLEND_MODES, 'pass-through': true };
const HSL_RANGE_NAMES: Record<HslRangeName, true> = {
  reds: true,
  yellows: true,
  greens: true,
  cyans: true,
  blues: true,
  magentas: true,
};
const BUFFER_KINDS: Record<BufferKind, true> = { rgba8: true, alpha8: true };

const ADJUSTMENT_TYPES: Record<AdjustmentParams['type'], true> = {
  hsl: true,
  curves: true,
  levels: true,
  exposure: true,
  contrast: true,
  highlights: true,
  shadows: true,
  lux: true,
  warmth: true,
  tint: true,
  splitTone: true,
  fade: true,
  vignette: true,
};

const MIN_CURVE_POINTS = 2;
const MAX_CURVE_POINTS = 16;
/**
 * Guards the recursive layer walk against stack exhaustion on hostile input. Well above the
 * model's nesting limit, so over-deep trees still reach `validateInvariants` and its message.
 */
const MAX_STRUCTURAL_DEPTH = 64;

type Fields = Record<string, unknown>;

function fail(path: string, problem: string): never {
  throw new ProjectFormatError('BAD_MANIFEST', `Invalid manifest: ${path} ${problem}`);
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, path: string): Fields {
  if (!isRecord(value)) fail(path, 'must be an object');
  return value;
}

function field(fields: Fields, key: string): unknown {
  return Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function string(fields: Fields, key: string, path: string): string {
  const value = field(fields, key);
  if (typeof value !== 'string') fail(`${path}.${key}`, 'must be a string');
  return value;
}

function id(fields: Fields, key: string, path: string): string {
  const value = string(fields, key, path);
  if (value.length === 0) fail(`${path}.${key}`, 'must not be empty');
  return value;
}

function boolean(fields: Fields, key: string, path: string): boolean {
  const value = field(fields, key);
  if (typeof value !== 'boolean') fail(`${path}.${key}`, 'must be a boolean');
  return value;
}

function number(
  fields: Fields,
  key: string,
  path: string,
  min = -Infinity,
  max = Infinity,
): number {
  const value = field(fields, key);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${path}.${key}`, 'must be a finite number');
  }
  if (value < min || value > max) fail(`${path}.${key}`, `must be in ${min}..${max}`);
  return value;
}

function integer(
  fields: Fields,
  key: string,
  path: string,
  min = -Infinity,
  max = Infinity,
): number {
  const value = number(fields, key, path, min, max);
  if (!Number.isInteger(value)) fail(`${path}.${key}`, 'must be an integer');
  return value;
}

function oneOf<T extends string>(
  fields: Fields,
  key: string,
  path: string,
  allowed: Record<T, true>,
): T {
  const value = field(fields, key);
  if (typeof value !== 'string' || !Object.hasOwn(allowed, value)) {
    fail(`${path}.${key}`, `must be one of ${Object.keys(allowed).join(', ')}`);
  }
  return value as T;
}

function array(fields: Fields, key: string, path: string): unknown[] {
  const value = field(fields, key);
  if (!Array.isArray(value)) fail(`${path}.${key}`, 'must be an array');
  return value;
}

function hslRange(value: unknown, path: string): HslRange {
  const fields = record(value, path);
  return {
    hue: number(fields, 'hue', path, -180, 180),
    saturation: number(fields, 'saturation', path, -100, 100),
    lightness: number(fields, 'lightness', path, -100, 100),
  };
}

function hslParams(value: unknown, path: string): HslParams {
  const fields = record(value, path);
  const rangesPath = `${path}.ranges`;
  const rangeFields = record(field(fields, 'ranges'), rangesPath);
  const ranges = {} as Record<HslRangeName, HslRange>;
  for (const name of Object.keys(HSL_RANGE_NAMES) as HslRangeName[]) {
    ranges[name] = hslRange(field(rangeFields, name), `${rangesPath}.${name}`);
  }
  return { master: hslRange(field(fields, 'master'), `${path}.master`), ranges };
}

function curve(fields: Fields, key: string, path: string): CurvePoint[] {
  const curvePath = `${path}.${key}`;
  const points = array(fields, key, path);
  if (points.length < MIN_CURVE_POINTS || points.length > MAX_CURVE_POINTS) {
    fail(curvePath, `must hold ${MIN_CURVE_POINTS}..${MAX_CURVE_POINTS} points`);
  }
  return points.map((point, index) => {
    const pointPath = `${curvePath}[${index}]`;
    const pointFields = record(point, pointPath);
    const x = number(pointFields, 'x', pointPath, 0, 255);
    const y = number(pointFields, 'y', pointPath, 0, 255);
    if (index > 0 && x <= (points[index - 1] as CurvePoint).x) {
      fail(`${pointPath}.x`, 'must be greater than the previous point');
    }
    return { x, y };
  });
}

function curvesParams(value: unknown, path: string): CurvesParams {
  const fields = record(value, path);
  return {
    rgb: curve(fields, 'rgb', path),
    r: curve(fields, 'r', path),
    g: curve(fields, 'g', path),
    b: curve(fields, 'b', path),
  };
}

function levelsChannel(value: unknown, path: string): LevelsChannel {
  const fields = record(value, path);
  return {
    inBlack: number(fields, 'inBlack', path, 0, 255),
    inWhite: number(fields, 'inWhite', path, 0, 255),
    gamma: number(fields, 'gamma', path, 0.1, 9.99),
    outBlack: number(fields, 'outBlack', path, 0, 255),
    outWhite: number(fields, 'outWhite', path, 0, 255),
  };
}

function levelsParams(value: unknown, path: string): LevelsParams {
  const fields = record(value, path);
  return {
    rgb: levelsChannel(field(fields, 'rgb'), `${path}.rgb`),
    r: levelsChannel(field(fields, 'r'), `${path}.r`),
    g: levelsChannel(field(fields, 'g'), `${path}.g`),
    b: levelsChannel(field(fields, 'b'), `${path}.b`),
  };
}

function exposureParams(value: unknown, path: string): ExposureParams {
  const fields = record(value, path);
  return {
    exposure: number(fields, 'exposure', path, -20, 20),
    offset: number(fields, 'offset', path, -0.5, 0.5),
    gamma: number(fields, 'gamma', path, 0.01, 9.99),
  };
}

function adjustment(value: unknown, path: string): AdjustmentParams {
  const fields = record(value, path);
  const type = oneOf<AdjustmentParams['type']>(fields, 'type', path, ADJUSTMENT_TYPES);
  const params = field(fields, 'params');
  const paramsPath = `${path}.params`;
  switch (type) {
    case 'hsl':
      return { type, params: hslParams(params, paramsPath) };
    case 'curves':
      return { type, params: curvesParams(params, paramsPath) };
    case 'levels':
      return { type, params: levelsParams(params, paramsPath) };
    case 'exposure':
      return { type, params: exposureParams(params, paramsPath) };
    default: {
      const extended = record(params, paramsPath);
      return readExtendedAdjustment(type, (key, min, max) =>
        number(extended, key, paramsPath, min, max),
      );
    }
  }
}

function mask(fields: Fields, path: string): LayerMask | null {
  const value = field(fields, 'mask');
  if (value === null) return null;
  const maskPath = `${path}.mask`;
  const maskFields = record(value, maskPath);
  return {
    buffer: id(maskFields, 'buffer', maskPath),
    enabled: boolean(maskFields, 'enabled', maskPath),
  };
}

function textColor(fields: Fields, key: string, path: string): TextColor {
  const channels = array(fields, key, path);
  const colorPath = `${path}.${key}`;
  if (channels.length !== 4) fail(colorPath, 'must contain four RGBA channels');

  function channel(index: number): number {
    const value = channels[index];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 255) {
      fail(`${colorPath}[${index}]`, 'must be an integer in 0..255');
    }
    return value;
  }

  return [channel(0), channel(1), channel(2), channel(3)];
}

function textLayerData(value: unknown, path: string): TextLayerData {
  const fields = record(value, path);
  const fontFamily = string(fields, 'fontFamily', path);
  if (fontFamily.trim().length === 0) fail(`${path}.fontFamily`, 'must not be blank');

  const data: TextLayerData = {
    text: string(fields, 'text', path),
    fontFamily,
    fontSize: number(fields, 'fontSize', path, 1, MAX_DOCUMENT_SIZE),
    color: textColor(fields, 'color', path),
    alignment: oneOf(fields, 'alignment', path, { left: true, center: true, right: true }),
  };

  const background = field(fields, 'background');
  if (background !== undefined) {
    const backgroundPath = `${path}.background`;
    const box = record(background, backgroundPath);
    data.background = {
      color: textColor(box, 'color', backgroundPath),
      padding: number(box, 'padding', backgroundPath, 0, MAX_DOCUMENT_SIZE),
    };
  }
  return data;
}

export function parsePixelLayerFraming(value: unknown, path: string): PixelLayerFraming {
  const fields = record(value, path);
  const sourcePath = `${path}.source`;
  const source = record(field(fields, 'source'), sourcePath);
  const cropPath = `${path}.crop`;
  const crop = record(field(fields, 'crop'), cropPath);
  return {
    source: {
      buffer: id(source, 'buffer', sourcePath),
      width: integer(source, 'width', sourcePath, 1),
      height: integer(source, 'height', sourcePath, 1),
    },
    crop: {
      x: number(crop, 'x', cropPath),
      y: number(crop, 'y', cropPath),
      width: number(crop, 'width', cropPath, Number.MIN_VALUE),
      height: number(crop, 'height', cropPath, Number.MIN_VALUE),
    },
    panX: number(fields, 'panX', path),
    panY: number(fields, 'panY', path),
    zoom: number(fields, 'zoom', path, Number.MIN_VALUE),
  };
}

function layer(value: unknown, path: string, depth: number): Layer {
  if (depth > MAX_STRUCTURAL_DEPTH)
    fail(path, `is nested deeper than ${MAX_STRUCTURAL_DEPTH} levels`);
  const fields = record(value, path);
  const kind = oneOf(fields, 'kind', path, { pixel: true, adjustment: true, group: true });
  const text = field(fields, 'text');
  if (kind !== 'pixel' && text !== undefined) fail(`${path}.text`, 'requires a pixel layer');
  const framing = field(fields, 'framing');
  if (kind !== 'pixel' && framing !== undefined) fail(`${path}.framing`, 'requires a pixel layer');
  const base = {
    id: id(fields, 'id', path),
    name: string(fields, 'name', path),
    visible: boolean(fields, 'visible', path),
    locked: boolean(fields, 'locked', path),
    opacity: number(fields, 'opacity', path, 0, 1),
    mask: mask(fields, path),
    clipped: boolean(fields, 'clipped', path),
  };
  switch (kind) {
    case 'pixel':
      return {
        ...base,
        kind,
        blendMode: oneOf(fields, 'blendMode', path, BLEND_MODES),
        buffer: id(fields, 'buffer', path),
        width: integer(fields, 'width', path, 1),
        height: integer(fields, 'height', path, 1),
        offsetX: number(fields, 'offsetX', path),
        offsetY: number(fields, 'offsetY', path),
        ...(text === undefined ? {} : { text: textLayerData(text, `${path}.text`) }),
        ...(framing === undefined
          ? {}
          : { framing: parsePixelLayerFraming(framing, `${path}.framing`) }),
      };
    case 'adjustment':
      return {
        ...base,
        kind,
        blendMode: oneOf(fields, 'blendMode', path, BLEND_MODES),
        adjustment: adjustment(field(fields, 'adjustment'), `${path}.adjustment`),
      };
    case 'group':
      return {
        ...base,
        kind,
        blendMode: oneOf(fields, 'blendMode', path, GROUP_BLEND_MODES),
        children: layers(fields, 'children', path, depth + 1),
        collapsed: boolean(fields, 'collapsed', path),
      };
  }
}

function layers(fields: Fields, key: string, path: string, depth: number): Layer[] {
  return array(fields, key, path).map((child, index) =>
    layer(child, `${path}.${key}[${index}]`, depth),
  );
}

function guide(value: unknown, path: string): Guide {
  const fields = record(value, path);
  return {
    id: id(fields, 'id', path),
    axis: oneOf(fields, 'axis', path, { x: true, y: true }),
    position: number(fields, 'position', path),
  };
}

function nullableId(fields: Fields, key: string, path: string): string | null {
  return field(fields, key) === null ? null : id(fields, key, path);
}

function manifestDocument(value: unknown): ManifestDocument {
  const path = 'document';
  const fields = record(value, path);
  return {
    id: id(fields, 'id', path),
    name: string(fields, 'name', path),
    width: integer(fields, 'width', path, MIN_DOCUMENT_SIZE, MAX_DOCUMENT_SIZE),
    height: integer(fields, 'height', path, MIN_DOCUMENT_SIZE, MAX_DOCUMENT_SIZE),
    ppi: number(fields, 'ppi', path, Number.MIN_VALUE),
    layers: layers(fields, 'layers', path, 0),
    activeLayerId: nullableId(fields, 'activeLayerId', path),
    selectedLayerIds: array(fields, 'selectedLayerIds', path).map((selected, index) => {
      const selectedPath = `${path}.selectedLayerIds[${index}]`;
      if (typeof selected !== 'string' || selected.length === 0) {
        fail(selectedPath, 'must be a non-empty string');
      }
      return selected;
    }),
    guides: array(fields, 'guides', path).map((entry, index) =>
      guide(entry, `${path}.guides[${index}]`),
    ),
    guidesLocked: boolean(fields, 'guidesLocked', path),
    colorSpace: oneOf(fields, 'colorSpace', path, { 'srgb-8': true }),
  };
}

function bufferEntries(value: unknown): Record<BufferId, BufferEntry> {
  const entries = record(value, 'buffers');
  // A null-prototype record keeps ids such as "__proto__" ordinary keys.
  const result = Object.create(null) as Record<BufferId, BufferEntry>;
  for (const [bufferId, entry] of Object.entries(entries)) {
    const path = `buffers[${JSON.stringify(bufferId)}]`;
    const fields = record(entry, path);
    result[bufferId] = {
      path: id(fields, 'path', path),
      kind: oneOf(fields, 'kind', path, BUFFER_KINDS),
      width: integer(fields, 'width', path, 1),
      height: integer(fields, 'height', path, 1),
    };
  }
  return result;
}

/**
 * Validates a parsed `manifest.json` and returns a clean copy holding only known fields.
 * The format marker and version are checked first, so a newer file is reported as
 * `UNSUPPORTED_VERSION` even when its shape changed.
 */
export function parseManifest(value: unknown): Manifest {
  if (!isRecord(value)) fail('manifest', 'must be a JSON object');
  if (field(value, 'format') !== PROJECT_FORMAT) fail('format', `must be "${PROJECT_FORMAT}"`);
  const version = integer(value, 'version', 'manifest', 1);
  if (version > PROJECT_FORMAT_VERSION) {
    throw new ProjectFormatError(
      'UNSUPPORTED_VERSION',
      `Project format version ${version} is newer than the supported version ${PROJECT_FORMAT_VERSION}`,
    );
  }
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_FORMAT_VERSION,
    app: string(value, 'app', 'manifest'),
    document: manifestDocument(field(value, 'document')),
    buffers: bufferEntries(field(value, 'buffers')),
  };
}

/** Throws `INVARIANT_VIOLATION` listing every model invariant the document breaks. */
export function assertDocumentInvariants(doc: Document): void {
  const errors = validateInvariants(doc);
  if (errors.length === 0) return;
  const details = errors
    .map((error) =>
      error.layerId === null ? error.message : `${error.message} (${error.layerId})`,
    )
    .join('; ');
  throw new ProjectFormatError('INVARIANT_VIOLATION', `Invalid document: ${details}`);
}
