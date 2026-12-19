// File flows between image files and documents. File > Open reads and decodes an image; File >
// Export composites a document on the CPU reference compositor (never the on-screen canvas, so
// the bytes do not depend on GPU precision) and writes PNG or JPEG with the document PPI.
//
// Results are plain data: the app layer creates the document and shows the error dialog. Errors
// are reduced to a fixed reason per typed error code and name only the file, never a full path
// or an OS message.

import { compositeDocument, NotYetSupportedError } from '../core/compositing/reference';
import type { PixelBuffers } from '../core/compositing/reference';
import { DEFAULT_PPI } from '../core/document/ops';
import type { Document } from '../core/document/types';
import {
  decodeImage,
  encodeJpeg,
  encodePng,
  ImageCodecError,
  MAX_IMAGE_SIDE,
  sniffImageMime,
  type ImageCodecErrorCode,
  type ImageMime,
} from './imageCodec';
import {
  NativeError,
  openFileDialog,
  readFile,
  saveFileDialog,
  writeFileAtomic,
  type FileFilter,
  type NativeErrorCode,
} from './native';
import { getJpegPpi, getPngPpi, MAX_JPEG_PPI, setJpegPpi, setPngPpi } from './ppiMetadata';

export const OPEN_IMAGE_FILTERS: readonly FileFilter[] = [
  { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
];

export type ExportFormat = 'png' | 'jpeg';

export const MIN_JPEG_QUALITY = 1;
export const MAX_JPEG_QUALITY = 100;
export const DEFAULT_JPEG_QUALITY = 90;

export interface ExportOptions {
  format: ExportFormat;
  /** JPEG quality, 1–100 (ignored for PNG). */
  quality: number;
}

const EXPORT_EXTENSIONS: Record<ExportFormat, readonly string[]> = {
  png: ['png'],
  jpeg: ['jpg', 'jpeg'],
};

const EXPORT_FILTERS: Record<ExportFormat, FileFilter> = {
  png: { name: 'PNG image', extensions: ['png'] },
  jpeg: { name: 'JPEG image', extensions: ['jpg', 'jpeg'] },
};

export interface OpenedImage {
  /** The opened file's name, e.g. `photo.png`. */
  fileName: string;
  /** File name without its extension: the document and layer name. */
  name: string;
  width: number;
  height: number;
  /** From PNG pHYs / JPEG JFIF density when present, else `DEFAULT_PPI`. */
  ppi: number;
  /** Straight RGBA8, rows top to bottom. */
  pixels: Uint8ClampedArray;
}

export interface FileActionFailure {
  status: 'failed';
  /** Dialog title, e.g. `CANNOT OPEN "photo.png"`. */
  title: string;
  /** One short sentence derived from the error code. */
  reason: string;
}

export type OpenImageResult =
  { status: 'opened'; image: OpenedImage } | { status: 'cancelled' } | FileActionFailure;

export type ExportImageResult =
  { status: 'exported'; path: string } | { status: 'cancelled' } | FileActionFailure;

type FileAction = 'open' | 'export';

const CODEC_REASONS: Record<ImageCodecErrorCode, string> = {
  UNSUPPORTED_FORMAT: 'The file is not a PNG, JPEG or WebP image.',
  CORRUPT_IMAGE: 'The image data is damaged or incomplete.',
  TOO_LARGE: `The image is larger than ${MAX_IMAGE_SIDE} px on a side.`,
};

const NATIVE_REASONS: Record<FileAction, Record<Exclude<NativeErrorCode, 'cancelled'>, string>> = {
  open: {
    'not-found': 'The file was not found.',
    'permission-denied': 'Access to the file was denied.',
    'io-error': 'The file could not be read.',
    'bad-request': 'The file location is not valid.',
  },
  export: {
    'not-found': 'The folder was not found.',
    'permission-denied': 'Access to the file was denied.',
    'io-error': 'The file could not be written.',
    'bad-request': 'The file location is not valid.',
  },
};

const UNSUPPORTED_LAYERS_REASON =
  'Documents with groups, clipping or adjustment layers cannot be exported yet.';

const FALLBACK_REASONS: Record<FileAction, string> = {
  open: 'The file could not be opened.',
  export: 'The image could not be encoded.',
};

const TITLES: Record<FileAction, string> = { open: 'CANNOT OPEN', export: 'CANNOT EXPORT' };

/** The last path segment (either separator), e.g. `photo.png` for `C:\pics\photo.png`. */
export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** A file name without its last extension; names that are only an extension stay as they are. */
export function stemOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/** Dialog title naming the file (or just the action when no file was chosen yet). */
export function failureTitle(action: FileAction, fileName: string | null): string {
  return fileName === null ? `${TITLES[action]} FILE` : `${TITLES[action]} "${fileName}"`;
}

/** A fixed, user-facing reason for a failure; raw error messages are never shown. */
export function failureReason(action: FileAction, error: unknown): string {
  if (error instanceof ImageCodecError) return CODEC_REASONS[error.code];
  if (error instanceof NativeError && error.code !== 'cancelled') {
    return NATIVE_REASONS[action][error.code];
  }
  if (error instanceof NotYetSupportedError) return UNSUPPORTED_LAYERS_REASON;
  return FALLBACK_REASONS[action];
}

function failure(action: FileAction, fileName: string | null, error: unknown): FileActionFailure {
  return {
    status: 'failed',
    title: failureTitle(action, fileName),
    reason: failureReason(action, error),
  };
}

function isCancelled(error: unknown): boolean {
  return error instanceof NativeError && error.code === 'cancelled';
}

const MIME_BY_EXTENSION: Record<string, ImageMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function mimeOf(fileName: string): ImageMime | undefined {
  const dot = fileName.lastIndexOf('.');
  return dot < 0 ? undefined : MIME_BY_EXTENSION[fileName.slice(dot + 1).toLowerCase()];
}

/** PPI stored in the file, or `DEFAULT_PPI` when absent, unreadable or not a positive number. */
export function readImagePpi(bytes: Uint8Array): number {
  let ppi: number | null = null;
  try {
    const format = sniffImageMime(bytes);
    if (format === 'image/png') ppi = getPngPpi(bytes);
    else if (format === 'image/jpeg') ppi = getJpegPpi(bytes);
  } catch {
    // Damaged metadata is not worth refusing an image that decoded: fall back to the default.
  }
  return ppi !== null && Number.isFinite(ppi) && ppi > 0 ? ppi : DEFAULT_PPI;
}

/**
 * File > Open for images: asks for a PNG, JPEG or WebP file, reads and decodes it. Nothing in the
 * app changes here; the caller turns the result into a document or an error dialog.
 */
export async function openImage(): Promise<OpenImageResult> {
  let path: string | null;
  try {
    path = await openFileDialog({ filters: [...OPEN_IMAGE_FILTERS] });
  } catch (error) {
    return isCancelled(error) ? { status: 'cancelled' } : failure('open', null, error);
  }
  if (path === null) return { status: 'cancelled' };

  const fileName = fileNameOf(path);
  try {
    const bytes = await readFile(path);
    const decoded = await decodeImage(bytes, mimeOf(fileName));
    return {
      status: 'opened',
      image: {
        fileName,
        name: stemOf(fileName),
        width: decoded.width,
        height: decoded.height,
        ppi: readImagePpi(bytes),
        pixels: decoded.pixels,
      },
    };
  } catch (error) {
    return failure('open', fileName, error);
  }
}

/** `<name>.<ext>` with characters Windows refuses in file names replaced by `-`. */
export function defaultExportName(docName: string, format: ExportFormat): string {
  const safe = docName.replace(/[<>:"/\\|?*]/g, '-').trim() || 'Untitled';
  return `${safe}.${EXPORT_EXTENSIONS[format][0]}`;
}

/** Appends the format's extension unless the chosen path already ends with one of its own. */
export function withExportExtension(path: string, format: ExportFormat): string {
  const lower = fileNameOf(path).toLowerCase();
  const extensions = EXPORT_EXTENSIONS[format];
  return extensions.some((ext) => lower.endsWith(`.${ext}`)) ? path : `${path}.${extensions[0]}`;
}

/** The JPEG quality as the 0–1 value the encoder takes, clamped to 1–100 whole steps first. */
export function jpegQualityFactor(quality: number): number {
  const steps = Number.isFinite(quality) ? Math.round(quality) : DEFAULT_JPEG_QUALITY;
  return Math.min(MAX_JPEG_QUALITY, Math.max(MIN_JPEG_QUALITY, steps)) / 100;
}

/**
 * The flattened visible document as file bytes: PNG keeps alpha, JPEG is composited on white.
 * Both carry the document PPI. Throws `NotYetSupportedError` for layer kinds the CPU compositor
 * does not handle yet.
 */
export async function encodeDocument(
  doc: Document,
  buffers: PixelBuffers,
  options: ExportOptions,
): Promise<Uint8Array> {
  const pixels = compositeDocument(doc, buffers).toStraightRgba8();
  if (options.format === 'png') {
    return setPngPpi(encodePng(pixels, doc.width, doc.height), doc.ppi);
  }
  const jpeg = await encodeJpeg(pixels, doc.width, doc.height, jpegQualityFactor(options.quality));
  return setJpegPpi(jpeg, Math.min(doc.ppi, MAX_JPEG_PPI));
}

/**
 * File > Export: asks where to save (default `<document>.png|jpg`), encodes the document and
 * writes it atomically. `buffers` must hold the document's pixel buffers; pass a snapshot so
 * edits made while the save dialog is open do not mix into the file.
 */
export async function exportImage(
  doc: Document,
  buffers: PixelBuffers,
  options: ExportOptions,
): Promise<ExportImageResult> {
  let chosen: string | null;
  try {
    chosen = await saveFileDialog({
      defaultPath: defaultExportName(doc.name, options.format),
      filters: [EXPORT_FILTERS[options.format]],
    });
  } catch (error) {
    return isCancelled(error) ? { status: 'cancelled' } : failure('export', null, error);
  }
  if (chosen === null) return { status: 'cancelled' };

  const path = withExportExtension(chosen, options.format);
  try {
    const bytes = await encodeDocument(doc, buffers, options);
    await writeFileAtomic(path, bytes);
    return { status: 'exported', path };
  } catch (error) {
    return failure('export', fileNameOf(path), error);
  }
}
