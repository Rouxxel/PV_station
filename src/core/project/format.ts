// `.pvs` project files: a ZIP holding `manifest.json` (deflated), one PNG per referenced buffer
// under `buffers/` and an optional `thumbnail.png` (both stored without extra compression).
// PNG encoding is injected through `PngCodec`, so this module stays pure and runs in Node tests.

import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';

import type { BufferId, Document, Layer } from '../document/types';
import {
  assertDocumentInvariants,
  parseManifest,
  parsePixelLayerFraming,
  PROJECT_FORMAT,
  PROJECT_FORMAT_VERSION,
  ProjectFormatError,
  type BufferEntry,
  type BufferKind,
  type Manifest,
  type ManifestDocument,
  type ProjectFormatErrorCode,
} from './validate';

export type { BufferEntry, BufferKind, Manifest, ManifestDocument, ProjectFormatErrorCode };
export { PROJECT_FORMAT, PROJECT_FORMAT_VERSION, ProjectFormatError };

export type PixelData = Uint8Array | Uint8ClampedArray;

export interface DecodedImage {
  width: number;
  height: number;
  /** `rgba8`: 4 bytes per pixel, straight alpha; `alpha8`: 1 byte per pixel. */
  kind: BufferKind;
  pixels: PixelData;
}

/** PNG encoder/decoder supplied by the caller (webview codec in the app, a fake in tests). */
export interface PngCodec {
  encodeRgba(pixels: PixelData, width: number, height: number): Promise<Uint8Array>;
  encodeGray(pixels: PixelData, width: number, height: number): Promise<Uint8Array>;
  decode(bytes: Uint8Array): Promise<DecodedImage>;
}

/** Straight RGBA8 image (the thumbnail). */
export interface RgbaImage {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
}

export interface SerializeOptions {
  /** Writer name and version, e.g. `"PV Station 0.1.0"`. */
  app: string;
  /** At most `MAX_THUMBNAIL_SIZE` px on the longest side. */
  thumbnail?: RgbaImage;
}

export interface LoadedProject {
  doc: Document;
  /** Every buffer the layer tree references: RGBA8 as `Uint8ClampedArray`, masks as `Uint8Array`. */
  buffers: Map<BufferId, Uint8ClampedArray | Uint8Array>;
  thumbnail?: RgbaImage;
}

export const MANIFEST_PATH = 'manifest.json';
export const THUMBNAIL_PATH = 'thumbnail.png';
export const MAX_THUMBNAIL_SIZE = 256;

const MANIFEST_LEVEL = 6;
// A fixed timestamp keeps the archive bytes deterministic (DOS time cannot go before 1980).
const ENTRY_MTIME = new Date(1980, 0, 1);

export function bufferPath(id: BufferId): string {
  return `buffers/${id}.png`;
}

const BYTES_PER_PIXEL: Record<BufferKind, number> = { rgba8: 4, alpha8: 1 };

interface BufferShape {
  kind: BufferKind;
  width: number;
  height: number;
}

function sameShape(a: BufferShape, b: BufferShape): boolean {
  return a.kind === b.kind && a.width === b.width && a.height === b.height;
}

function describeShape(shape: BufferShape): string {
  return `${shape.kind} ${shape.width}x${shape.height}`;
}

/**
 * The shape the layer tree requires of every buffer it references, in tree order (the order of
 * `collectBuffers`). Display and framing source buffers hold RGBA8 at their declared sizes.
 * Masks hold 8-bit alpha at the document size.
 */
function requiredShapes(
  doc: Pick<Document, 'layers' | 'width' | 'height'>,
): Map<BufferId, BufferShape> {
  const shapes = new Map<BufferId, BufferShape>();
  const displayBuffers = new Set<BufferId>();
  const framingSources = new Set<BufferId>();
  const require = (bufferId: BufferId, shape: BufferShape): void => {
    const existing = shapes.get(bufferId);
    if (existing && !sameShape(existing, shape)) {
      throw new ProjectFormatError(
        'BUFFER_SIZE_MISMATCH',
        `Buffer ${bufferId} is referenced as ${describeShape(existing)} and as ${describeShape(shape)}`,
      );
    }
    shapes.set(bufferId, shape);
  };
  const visit = (layers: readonly Layer[]): void => {
    for (const layer of layers) {
      if (layer.kind === 'pixel') {
        require(layer.buffer, { kind: 'rgba8', width: layer.width, height: layer.height });
        displayBuffers.add(layer.buffer);
        if (layer.framing !== undefined) {
          const { source } = parsePixelLayerFraming(layer.framing, `layer ${layer.id}.framing`);
          require(source.buffer, { kind: 'rgba8', width: source.width, height: source.height });
          framingSources.add(source.buffer);
        }
      }
      if (layer.mask) {
        require(layer.mask.buffer, { kind: 'alpha8', width: doc.width, height: doc.height });
      }
      if (layer.kind === 'group') visit(layer.children);
    }
  };
  visit(doc.layers);
  for (const source of framingSources) {
    if (displayBuffers.has(source)) {
      throw new ProjectFormatError(
        'BAD_MANIFEST',
        `Framing source buffer ${source} is also used as a display buffer`,
      );
    }
  }
  return shapes;
}

function expectedLength(shape: BufferShape): number {
  return shape.width * shape.height * BYTES_PER_PIXEL[shape.kind];
}

function manifestDocument(doc: Document): ManifestDocument {
  // Selections are transient: they are not part of a saved project.
  return {
    id: doc.id,
    name: doc.name,
    width: doc.width,
    height: doc.height,
    ppi: doc.ppi,
    layers: doc.layers,
    activeLayerId: doc.activeLayerId,
    selectedLayerIds: doc.selectedLayerIds,
    guides: doc.guides,
    guidesLocked: doc.guidesLocked,
    colorSpace: doc.colorSpace,
  };
}

/** Serializes a document and its buffers into `.pvs` bytes. The output is deterministic. */
export async function serializeProject(
  doc: Document,
  buffers: ReadonlyMap<BufferId, PixelData>,
  codec: PngCodec,
  options: SerializeOptions,
): Promise<Uint8Array> {
  assertDocumentInvariants(doc);
  const shapes = requiredShapes(doc);

  const entries = Object.create(null) as Record<BufferId, BufferEntry>;
  const files: Zippable = {};
  const pngs: [string, Uint8Array][] = [];
  for (const [bufferId, shape] of shapes) {
    const path = bufferPath(bufferId);
    const pixels = buffers.get(bufferId);
    if (!pixels) {
      throw new ProjectFormatError(
        'MISSING_BUFFER',
        `No pixel data for buffer ${bufferId} (${path})`,
      );
    }
    if (pixels.length !== expectedLength(shape)) {
      throw new ProjectFormatError(
        'BUFFER_SIZE_MISMATCH',
        `Buffer ${bufferId} holds ${pixels.length} bytes, expected ${expectedLength(shape)} for ${describeShape(shape)}`,
      );
    }
    const png =
      shape.kind === 'rgba8'
        ? await codec.encodeRgba(pixels, shape.width, shape.height)
        : await codec.encodeGray(pixels, shape.width, shape.height);
    entries[bufferId] = { path, ...shape };
    pngs.push([path, png]);
  }

  const manifest: Manifest = {
    format: PROJECT_FORMAT,
    version: PROJECT_FORMAT_VERSION,
    app: options.app,
    document: manifestDocument(doc),
    buffers: entries,
  };
  files[MANIFEST_PATH] = [strToU8(JSON.stringify(manifest)), { level: MANIFEST_LEVEL }];

  const { thumbnail } = options;
  if (thumbnail) {
    const { width, height, pixels } = thumbnail;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      Math.max(width, height) > MAX_THUMBNAIL_SIZE ||
      pixels.length !== width * height * 4
    ) {
      throw new RangeError(
        `Thumbnail must be RGBA8 with 1..${MAX_THUMBNAIL_SIZE} px per side, got ${width}x${height} (${pixels.length} bytes)`,
      );
    }
    files[THUMBNAIL_PATH] = [await codec.encodeRgba(pixels, width, height), { level: 0 }];
  }
  for (const [path, png] of pngs) files[path] = [png, { level: 0 }];

  return zipSync(files, { mtime: ENTRY_MTIME });
}

function unzipEntries(
  bytes: Uint8Array,
  wanted: (name: string) => boolean,
): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes, { filter: (file) => wanted(file.name) });
  } catch (cause) {
    throw new ProjectFormatError('NOT_A_ZIP', 'The file is not a valid project archive', { cause });
  }
}

async function decodeEntry(
  codec: PngCodec,
  bytes: Uint8Array,
  path: string,
  shape: BufferShape,
): Promise<PixelData> {
  let image: DecodedImage;
  try {
    image = await codec.decode(bytes);
  } catch (cause) {
    throw new ProjectFormatError('BAD_BUFFER', `${path} is not a readable PNG image`, { cause });
  }
  if (image.kind !== shape.kind) {
    throw new ProjectFormatError(
      'BAD_BUFFER',
      `${path} holds ${image.kind} data, expected ${shape.kind}`,
    );
  }
  if (
    image.width !== shape.width ||
    image.height !== shape.height ||
    image.pixels.length !== expectedLength(shape)
  ) {
    throw new ProjectFormatError(
      'BUFFER_SIZE_MISMATCH',
      `${path} is ${image.width}x${image.height}, expected ${shape.width}x${shape.height}`,
    );
  }
  return image.pixels;
}

/**
 * Reads `.pvs` bytes. The manifest is validated before anything else is built; every buffer the
 * layer tree references must be listed and present with the right size. Unreferenced files and
 * manifest entries are ignored. Throws `ProjectFormatError` on any problem.
 */
export async function deserializeProject(
  bytes: Uint8Array,
  codec: PngCodec,
): Promise<LoadedProject> {
  const head = unzipEntries(bytes, (name) => name === MANIFEST_PATH);
  const manifestBytes = head[MANIFEST_PATH];
  if (!manifestBytes) {
    throw new ProjectFormatError('MISSING_MANIFEST', `The project archive has no ${MANIFEST_PATH}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(strFromU8(manifestBytes));
  } catch (cause) {
    throw new ProjectFormatError('BAD_MANIFEST', `${MANIFEST_PATH} is not valid JSON`, { cause });
  }
  const manifest = parseManifest(json);
  const doc: Document = { ...manifest.document, selection: null };
  assertDocumentInvariants(doc);
  const shapes = requiredShapes(doc);

  const paths = new Map<BufferId, string>();
  for (const [bufferId, shape] of shapes) {
    const entry = Object.hasOwn(manifest.buffers, bufferId)
      ? manifest.buffers[bufferId]
      : undefined;
    if (!entry) {
      throw new ProjectFormatError(
        'MISSING_BUFFER',
        `The manifest has no entry for ${bufferPath(bufferId)} (buffer ${bufferId})`,
      );
    }
    if (!sameShape(entry, shape)) {
      throw new ProjectFormatError(
        'BUFFER_SIZE_MISMATCH',
        `${entry.path} is listed as ${describeShape(entry)}, the layer tree needs ${describeShape(shape)}`,
      );
    }
    paths.set(bufferId, entry.path);
  }

  const wanted = new Set([...paths.values(), THUMBNAIL_PATH]);
  const files = unzipEntries(bytes, (name) => wanted.has(name));

  const buffers = new Map<BufferId, Uint8ClampedArray | Uint8Array>();
  for (const [bufferId, shape] of shapes) {
    const path = paths.get(bufferId)!;
    const png = Object.hasOwn(files, path) ? files[path] : undefined;
    if (!png)
      throw new ProjectFormatError('MISSING_BUFFER', `The project archive is missing ${path}`);
    const pixels = await decodeEntry(codec, png, path, shape);
    buffers.set(
      bufferId,
      shape.kind === 'rgba8'
        ? new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length)
        : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length),
    );
  }

  const result: LoadedProject = { doc, buffers };
  const thumbnail = await readThumbnail(codec, files[THUMBNAIL_PATH]);
  if (thumbnail) result.thumbnail = thumbnail;
  return result;
}

/** A broken or odd thumbnail never blocks opening the project: it is dropped instead. */
async function readThumbnail(
  codec: PngCodec,
  png: Uint8Array | undefined,
): Promise<RgbaImage | undefined> {
  if (!png) return undefined;
  try {
    const image = await codec.decode(png);
    if (image.kind !== 'rgba8' || image.pixels.length !== image.width * image.height * 4)
      return undefined;
    const { pixels } = image;
    return {
      width: image.width,
      height: image.height,
      pixels: new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length),
    };
  } catch {
    return undefined;
  }
}
