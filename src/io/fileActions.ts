// File flows between files and documents. File > Open reads and decodes an image or reads a
// `.pvs` project; File > Save / Save As serializes a document as a project and writes it
// atomically; File > Export composites a document on the CPU reference compositor (never the
// on-screen canvas, so the bytes do not depend on GPU precision) and writes PNG or JPEG with the
// document PPI.
//
// Results are plain data: the app layer creates the document and shows the error dialog. Errors
// are reduced to a fixed reason per typed error code and name only the file, never a full path
// or an OS message.

import { NotYetSupportedError } from '../core/compositing/reference';
import type { PixelBuffers } from '../core/compositing/reference';
import type { Document } from '../core/document/types';
import {
  ProjectFormatError,
  type LoadedProject,
  type ProjectFormatErrorCode,
} from '../core/project/format';
import {
  ImageCodecError,
  MAX_IMAGE_SIDE,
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
import {
  exportDocumentBytes,
  openImageBytes,
  openProjectBytes,
  serializeSavedProject,
} from './projectSerialization';

export {
  DEFAULT_JPEG_QUALITY,
  MAX_JPEG_QUALITY,
  MIN_JPEG_QUALITY,
  downscaleRgba,
  jpegQualityFactor,
  projectThumbnail,
  readImagePpi,
} from './fileCodecs';

export const OPEN_IMAGE_FILTERS: readonly FileFilter[] = [
  { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
];

export const PROJECT_EXTENSION = 'pvs';

export const PROJECT_FILTER: FileFilter = {
  name: 'PV Station project',
  extensions: [PROJECT_EXTENSION],
};

/** File > Open: images and projects together first (the default), then each kind alone. */
export const OPEN_FILE_FILTERS: readonly FileFilter[] = [
  {
    name: 'Images and projects',
    extensions: [...(OPEN_IMAGE_FILTERS[0]?.extensions ?? []), PROJECT_EXTENSION],
  },
  ...OPEN_IMAGE_FILTERS,
  PROJECT_FILTER,
];

/** Writer name stored in saved projects. */
export const PROJECT_APP = 'PV Station 0.1.0';

export type ExportFormat = 'png' | 'jpeg';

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

/**
 * Dialog title parts: an uppercase label and, when a file was chosen, its name kept in its real
 * case (the dialog shows `CANNOT OPEN "Photo.png"`).
 */
export interface FailureTitle {
  label: string;
  name: string;
}

export interface FileActionFailure {
  status: 'failed';
  /** Dialog title: a plain label (`CANNOT OPEN FILE`) or a label plus the file name. */
  title: string | FailureTitle;
  /** One short sentence derived from the error code. */
  reason: string;
}

export type OpenImageResult =
  { status: 'opened'; image: OpenedImage } | { status: 'cancelled' } | FileActionFailure;

export type ExportImageResult =
  { status: 'exported'; path: string } | { status: 'cancelled' } | FileActionFailure;

type FileAction = 'open' | 'export' | 'save';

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
  save: {
    'not-found': 'The folder was not found.',
    'permission-denied': 'Access to the file was denied.',
    'io-error': 'The file could not be written.',
    'bad-request': 'The file location is not valid.',
  },
};

const PROJECT_REASONS: Record<ProjectFormatErrorCode, string> = {
  NOT_A_ZIP: 'FILE IS DAMAGED: it is not a readable PV Station project.',
  MISSING_MANIFEST: 'FILE IS DAMAGED: the project description is missing.',
  BAD_MANIFEST: 'FILE IS DAMAGED: the project description cannot be read.',
  UNSUPPORTED_VERSION: 'NEWER FILE VERSION: the project was saved by a newer PV Station.',
  MISSING_BUFFER: 'MISSING LAYER DATA: pixels for a layer or mask are missing.',
  BAD_BUFFER: 'FILE IS DAMAGED: layer pixel data cannot be read.',
  BUFFER_SIZE_MISMATCH: 'FILE IS DAMAGED: layer pixel data has the wrong size.',
  INVARIANT_VIOLATION: 'FILE IS DAMAGED: the layer structure is not valid.',
};

const UNSUPPORTED_LAYERS_REASON =
  'Documents with groups, clipping or adjustment layers cannot be exported yet.';

const FALLBACK_REASONS: Record<FileAction, string> = {
  open: 'The file could not be opened.',
  export: 'The image could not be encoded.',
  save: 'The project could not be written.',
};

const TITLES: Record<FileAction, string> = {
  open: 'CANNOT OPEN',
  export: 'CANNOT EXPORT',
  save: 'CANNOT SAVE',
};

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
export function failureTitle(action: FileAction, fileName: string | null): string | FailureTitle {
  return fileName === null ? `${TITLES[action]} FILE` : { label: TITLES[action], name: fileName };
}

/** A fixed, user-facing reason for a failure; raw error messages are never shown. */
export function failureReason(action: FileAction, error: unknown): string {
  if (error instanceof ImageCodecError) return CODEC_REASONS[error.code];
  if (error instanceof NativeError && error.code !== 'cancelled') {
    return NATIVE_REASONS[action][error.code];
  }
  if (error instanceof NotYetSupportedError) return UNSUPPORTED_LAYERS_REASON;
  if (error instanceof ProjectFormatError) return PROJECT_REASONS[error.code];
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

/** Shared image picker for Open and Place: images only, then decode the chosen file. */
async function pickImage(): Promise<OpenImageResult> {
  let path: string | null;
  try {
    path = await openFileDialog({ filters: [...OPEN_IMAGE_FILTERS] });
  } catch (error) {
    return isCancelled(error) ? { status: 'cancelled' } : failure('open', null, error);
  }
  if (path === null) return { status: 'cancelled' };
  return readImageFile(path);
}

/**
 * File > Open for images: asks for a PNG, JPEG or WebP file, reads and decodes it. Nothing in the
 * app changes here; the caller turns the result into a document or an error dialog.
 */
export function openImage(): Promise<OpenImageResult> {
  return pickImage();
}

export type PlaceImageResult = OpenImageResult;

/**
 * File > Place: asks for a PNG, JPEG or WebP file, reads and decodes it. Nothing in the app
 * changes here; the caller embeds the pixels as a layer or shows the error.
 */
export function placeImage(): Promise<PlaceImageResult> {
  return pickImage();
}

/** Reads and decodes the image at `path` (File > Open after the dialog). */
export async function readImageFile(
  path: string,
): Promise<Exclude<OpenImageResult, { status: 'cancelled' }>> {
  const fileName = fileNameOf(path);
  try {
    const bytes = await readFile(path);
    const decoded = await openImageBytes(bytes, mimeOf(fileName));
    return {
      status: 'opened',
      image: {
        fileName,
        name: stemOf(fileName),
        width: decoded.width,
        height: decoded.height,
        ppi: decoded.ppi,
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

/**
 * The flattened visible document as file bytes: PNG keeps alpha, JPEG is composited on white.
 * Both carry the document PPI. Throws `NotYetSupportedError` for layer kinds the CPU compositor
 * does not handle yet.
 */
export function encodeDocument(
  doc: Document,
  buffers: PixelBuffers,
  options: ExportOptions,
): Promise<Uint8Array> {
  return exportDocumentBytes(doc, buffers, options);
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
    await writeFileAtomic(path, bytes, { allowTransfer: true });
    return { status: 'exported', path };
  } catch (error) {
    return failure('export', fileNameOf(path), error);
  }
}

// ---------------------------------------------------------------------------------------------
// Projects (`.pvs`)

export type ChooseFileResult =
  { status: 'chosen'; path: string } | { status: 'cancelled' } | FileActionFailure;

/** File > Open's dialog for images and projects; nothing is read yet. */
export async function chooseFileToOpen(): Promise<ChooseFileResult> {
  let path: string | null;
  try {
    path = await openFileDialog({ filters: [...OPEN_FILE_FILTERS] });
  } catch (error) {
    return isCancelled(error) ? { status: 'cancelled' } : failure('open', null, error);
  }
  return path === null ? { status: 'cancelled' } : { status: 'chosen', path };
}

/** True when the path names a project file (by its `.pvs` extension). */
export function isProjectPath(path: string): boolean {
  return fileNameOf(path).toLowerCase().endsWith(`.${PROJECT_EXTENSION}`);
}

/**
 * Whether two paths name the same file: separators are ignored, and Windows paths (drive letter,
 * UNC or backslashes) compare without case like the file system does.
 */
export function samePath(a: string, b: string): boolean {
  const windows = (p: string) => /^[a-z]:|\\/i.test(p);
  const norm = (p: string) => p.replace(/\\/g, '/');
  if (windows(a) || windows(b)) return norm(a).toLowerCase() === norm(b).toLowerCase();
  return norm(a) === norm(b);
}

export interface OpenedProject {
  path: string;
  fileName: string;
  /** File name without extension: the document name after opening. */
  name: string;
  project: LoadedProject;
}

export type OpenProjectResult = { status: 'opened'; opened: OpenedProject } | FileActionFailure;

/** Reads and validates the project at `path`. Nothing in the app changes here. */
export async function openProject(path: string): Promise<OpenProjectResult> {
  const fileName = fileNameOf(path);
  try {
    const bytes = await readFile(path);
    const project = await openProjectBytes(bytes);
    return { status: 'opened', opened: { path, fileName, name: stemOf(fileName), project } };
  } catch (error) {
    return failure('open', fileName, error);
  }
}

/** `<name>.pvs` with characters Windows refuses in file names replaced by `-`. */
export function defaultProjectName(docName: string): string {
  const safe = docName.replace(/[<>:"/\\|?*]/g, '-').trim() || 'Untitled';
  return `${safe}.${PROJECT_EXTENSION}`;
}

/** Appends `.pvs` unless the chosen path already ends with it. */
export function withProjectExtension(path: string): string {
  return isProjectPath(path) ? path : `${path}.${PROJECT_EXTENSION}`;
}

export interface SavedProject {
  path: string;
  /** The document name stored in the file: the file name without extension. */
  name: string;
}

export type SaveProjectResult =
  { status: 'saved'; saved: SavedProject } | { status: 'cancelled' } | FileActionFailure;

// Serialize writes to a path in request order, even when a newer snapshot would encode faster.
const projectWrites = new Map<string, Promise<SaveProjectResult>>();

function enqueueProjectWrite(
  doc: Document,
  buffers: PixelBuffers,
  path: string,
): Promise<SaveProjectResult> {
  const key = [...projectWrites.keys()].find((inFlight) => samePath(inFlight, path)) ?? path;
  const previous = projectWrites.get(key);
  const queued = previous
    ? previous.then(() => writeProject(doc, buffers, path))
    : writeProject(doc, buffers, path);
  projectWrites.set(key, queued);
  return queued.finally(() => {
    if (projectWrites.get(key) === queued) projectWrites.delete(key);
  });
}

/** Serializes the document under the file's name and writes it atomically to `path`. */
async function writeProject(
  doc: Document,
  buffers: PixelBuffers,
  path: string,
): Promise<SaveProjectResult> {
  const fileName = fileNameOf(path);
  const name = stemOf(fileName);
  try {
    const named = doc.name === name ? doc : { ...doc, name };
    const bytes = await serializeSavedProject(named, buffers, PROJECT_APP);
    await writeFileAtomic(path, bytes, { allowTransfer: true });
    return { status: 'saved', saved: { path, name } };
  } catch (error) {
    return failure('save', fileName, error);
  }
}

/**
 * File > Save As: asks where to save (default `<document>.pvs`) and writes the project. Pass a
 * snapshot of the buffers so edits made while the dialog is open do not mix into the file.
 */
export async function saveProjectAs(
  doc: Document,
  buffers: PixelBuffers,
): Promise<SaveProjectResult> {
  let chosen: string | null;
  try {
    chosen = await saveFileDialog({
      defaultPath: defaultProjectName(doc.name),
      filters: [PROJECT_FILTER],
    });
  } catch (error) {
    return isCancelled(error) ? { status: 'cancelled' } : failure('save', null, error);
  }
  if (chosen === null) return { status: 'cancelled' };
  return enqueueProjectWrite(doc, buffers, withProjectExtension(chosen));
}

/**
 * File > Save: writes over `filePath` when it is a project file, otherwise (untitled, or opened
 * from an image) behaves like Save As.
 */
export async function saveProject(
  doc: Document,
  buffers: PixelBuffers,
  filePath: string | null,
): Promise<SaveProjectResult> {
  if (filePath !== null && isProjectPath(filePath))
    return enqueueProjectWrite(doc, buffers, filePath);
  return saveProjectAs(doc, buffers);
}
