import type { VideoExportRequest, VideoExportProgress } from './videoExport';
import type { Rational } from '../core/video/time';
import { videoColorFromMediaFoundation, type VideoColor } from '../core/video/color';
import { copyForWorker } from '../core/workerTask';
// The only module that talks to Tauri: file bytes through the native commands in
// src-tauri/src/commands/files.rs, file dialogs through the dialog plugin, and the app data
// directory. Outside Tauri (browser dev server, tests) the same API is served by an in-memory
// virtual file system and dialogs answered by an injectable responder.

import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { appDataDir as tauriAppDataDir } from '@tauri-apps/api/path';
import { open as tauriOpen, save as tauriSave } from '@tauri-apps/plugin-dialog';

export type NativeErrorCode =
  'not-found' | 'permission-denied' | 'io-error' | 'bad-request' | 'cancelled';

const NATIVE_ERROR_CODES: readonly NativeErrorCode[] = [
  'not-found',
  'permission-denied',
  'io-error',
  'bad-request',
  'cancelled',
];

const MESSAGES: Record<NativeErrorCode, string> = {
  'not-found': 'File or folder not found',
  'permission-denied': 'Permission denied',
  'io-error': 'Could not read or write the file',
  'bad-request': 'Invalid file request',
  cancelled: 'Cancelled',
};

/** A failed native operation, reduced to a fixed code (paths and OS messages are never included). */
export class NativeError extends Error {
  readonly code: NativeErrorCode;

  constructor(code: NativeErrorCode) {
    super(MESSAGES[code]);
    this.name = 'NativeError';
    this.code = code;
  }
}

/** Maps a rejection from `invoke` (a fixed label string) to a `NativeError`. */
export function toNativeError(error: unknown): NativeError {
  if (error instanceof NativeError) return error;
  const label = typeof error === 'string' ? error : undefined;
  const code = NATIVE_ERROR_CODES.find((candidate) => candidate === label);
  return new NativeError(code ?? 'io-error');
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toNativeError(error);
  }
}

export interface FileFilter {
  /** Shown in the dialog's filter selector, e.g. "Images". */
  name: string;
  /** Extensions without a dot, e.g. ["png", "jpg"]. */
  extensions: string[];
}

export interface OpenFileDialogOptions {
  filters: FileFilter[];
  multiple?: boolean;
}

export interface SaveFileDialogOptions {
  defaultPath: string;
  filters: FileFilter[];
}

/** What the browser-fallback dialog responder is asked to answer. */
export type DialogRequest =
  | { kind: 'open'; filters: FileFilter[]; multiple: boolean }
  | { kind: 'save'; defaultPath: string; filters: FileFilter[] };

/** Returns the chosen path(s), or null for a cancelled dialog. */
export type DialogResponder = (
  request: DialogRequest,
) => string | string[] | null | Promise<string | string[] | null>;

/** Whether the app runs inside the Tauri webview (false in the browser and in Node tests). */
export function isNative(): boolean {
  return isTauri();
}

// ---------------------------------------------------------------------------------------------
// Browser fallback: in-memory virtual file system.

/** App data directory reported outside Tauri. */
export const VIRTUAL_APP_DATA_DIR = '/virtual/app-data';

const virtualFiles = new Map<string, Uint8Array>();
let dialogResponder: DialogResponder | null = null;

/** Normalises separators and trailing slashes so `a\b` and `a/b/` name the same entry. */
function virtualKey(path: string): string {
  const key = path.replace(/\\/g, '/').replace(/\/+/g, '/');
  return key.length > 1 ? key.replace(/\/$/, '') : key;
}

function checkPath(path: string): string {
  if (typeof path !== 'string' || path.trim() === '') throw new NativeError('bad-request');
  return virtualKey(path);
}

function virtualRead(path: string): Promise<Uint8Array> {
  const bytes = virtualFiles.get(checkPath(path));
  if (!bytes) throw new NativeError('not-found');
  return copyForWorker(bytes);
}

function virtualWrite(path: string, bytes: Uint8Array, allowTransfer: boolean): void {
  const key = checkPath(path);
  const prefix = `${key}/`;
  // Writing over a folder fails natively too.
  if ([...virtualFiles.keys()].some((existing) => existing.startsWith(prefix))) {
    throw new NativeError('permission-denied');
  }
  // A single Map.set is the atomic replace: readers see the old or the new bytes, never a mix.
  const buffer = bytes.buffer;
  const contents =
    allowTransfer && buffer instanceof ArrayBuffer
      ? structuredClone(bytes, { transfer: [buffer] })
      : bytes.slice();
  virtualFiles.set(key, contents);
}

function virtualRemove(path: string): void {
  if (!virtualFiles.delete(checkPath(path))) throw new NativeError('not-found');
}

function virtualList(path: string): string[] {
  const key = checkPath(path);
  const prefix = key === '/' ? '/' : `${key}/`;
  let folderExists = false;
  const names: string[] = [];
  for (const existing of virtualFiles.keys()) {
    if (!existing.startsWith(prefix)) continue;
    folderExists = true;
    const rest = existing.slice(prefix.length);
    if (!rest.includes('/')) names.push(rest);
  }
  // Folders exist implicitly while they contain files.
  if (!folderExists) throw new NativeError('not-found');
  return names.sort();
}

async function virtualDialog(request: DialogRequest): Promise<string | string[] | null> {
  return dialogResponder ? await dialogResponder(request) : null;
}

/** Test hook: answers file dialogs outside Tauri (no responder → every dialog is cancelled). */
export function setDialogResponder(responder: DialogResponder | null): void {
  dialogResponder = responder;
}

/** Test hook: empties the browser-fallback file system. */
export function resetVirtualFileSystem(): void {
  virtualFiles.clear();
}

// ---------------------------------------------------------------------------------------------
// Public API

/** Reads a whole file. */
export async function readFile(path: string): Promise<Uint8Array> {
  if (!isNative()) return call(async () => virtualRead(path));
  return call(async () => new Uint8Array(await invoke<ArrayBuffer>('read_file', { path })));
}

/**
 * Writes a file atomically: the previous content survives a failed or interrupted write.
 * Set allowTransfer only when the caller can relinquish ownership of the backing buffer.
 */
export async function writeFileAtomic(
  path: string,
  bytes: Uint8Array,
  { allowTransfer = false }: { allowTransfer?: boolean } = {},
): Promise<void> {
  if (!isNative()) return call(async () => virtualWrite(path, bytes, allowTransfer));
  await call(() =>
    invoke<null>('write_file_atomic', bytes, {
      headers: { 'x-path': encodeURIComponent(path) },
    }),
  );
}

/** Removes a file; a missing file is `not-found`. */
export async function removeFile(path: string): Promise<void> {
  if (!isNative()) return call(async () => virtualRemove(path));
  await call(() => invoke<null>('remove_file', { path }));
}

/** Names of the regular files directly in a folder, sorted. */
export async function listDir(path: string): Promise<string[]> {
  if (!isNative()) return call(async () => virtualList(path));
  return call(() => invoke<string[]>('list_dir', { path }));
}

function firstPath(result: string | string[] | null): string | null {
  if (Array.isArray(result)) return result[0] ?? null;
  return result;
}

function allPaths(result: string | string[] | null): string[] | null {
  if (result === null) return null;
  const paths = Array.isArray(result) ? result : [result];
  return paths.length > 0 ? paths : null;
}

/** Shows an open-file dialog; resolves to the chosen path(s), or null when cancelled. */
export function openFileDialog(
  options: OpenFileDialogOptions & { multiple: true },
): Promise<string[] | null>;
export function openFileDialog(
  options: OpenFileDialogOptions & { multiple?: false },
): Promise<string | null>;
export async function openFileDialog(
  options: OpenFileDialogOptions,
): Promise<string | string[] | null> {
  const multiple = options.multiple ?? false;
  const result = await call(() =>
    isNative()
      ? tauriOpen({ filters: options.filters, multiple, directory: false })
      : virtualDialog({ kind: 'open', filters: options.filters, multiple }),
  );
  return multiple ? allPaths(result) : firstPath(result);
}

/** Shows a save-file dialog; resolves to the chosen path, or null when cancelled. */
export async function saveFileDialog(options: SaveFileDialogOptions): Promise<string | null> {
  const result = await call(() =>
    isNative()
      ? tauriSave({ defaultPath: options.defaultPath, filters: options.filters })
      : virtualDialog({ kind: 'save', defaultPath: options.defaultPath, filters: options.filters }),
  );
  return firstPath(result);
}

export interface ProbeTiming {
  count: number;
  first100ns: number;
  last100ns: number;
  end100ns: number;
  variableCadence: boolean;
}

export interface MediaProbeReport {
  video: {
    width: number;
    height: number;
    rotation: number;
    frameRateNumerator: number;
    frameRateDenominator: number;
    timing: ProbeTiming;
  } | null;
  audio: { channels: number; sampleRate: number; timing: ProbeTiming } | null;
}

interface PickedMedia {
  path: string;
  /** Still images are validated by the shared frontend decoder. */
  report: MediaProbeReport | null;
  playbackKey?: string;
}

const playbackKeys = new Map<string, string>();

export interface VideoPlayback {
  url: string;
  close: () => void;
}

/** Open a playback URL without passing a filesystem path across the native boundary. */
export async function openVideoPlayback(path: string): Promise<VideoPlayback> {
  if (!isNative()) {
    const bytes = await readFile(path);
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer]));
    return { url, close: () => URL.revokeObjectURL(url) };
  }
  const sourceKey = playbackKeys.get(path);
  if (!sourceKey) throw new Error('Relink this video in the Media Bin before playback.');
  const session = await call(() => invoke<string>('video_playback_open', { sourceKey }));
  return {
    url: `http://pv-media.localhost/${session}.mp4`,
    close: () => void invoke('video_playback_close', { session }).catch(() => undefined),
  };
}

const MEDIA_FILTER = { name: 'Media', extensions: ['mp4', 'wav', 'png', 'jpg', 'jpeg'] };
type MediaProbeResponder = (path: string) => Promise<MediaProbeReport>;
let mediaProbeResponder: MediaProbeResponder | null = null;

/** Browser test hook for the Windows-only AV probe. */
export function setMediaProbeResponder(responder: MediaProbeResponder | null): void {
  mediaProbeResponder = responder;
}

const MEDIA_ERRORS: Readonly<Record<string, string>> = {
  busy: 'Another media operation is still running.',
  'unsupported-media': 'This media format is unsupported. Choose H.264 MP4, PCM WAV, PNG, or JPEG.',
  'corrupt-media': 'The media file is corrupt or incomplete.',
  'media-backend-unavailable': 'Windows Media Foundation is unavailable.',
  'media-backend-timeout': 'The media check timed out.',
};

/** Native import selects its own path via the OS picker before opening media. */
export async function pickLocalMedia(): Promise<PickedMedia | null> {
  try {
    if (isNative()) {
      const picked = await invoke<PickedMedia>('video_probe');
      if (picked.playbackKey) playbackKeys.set(picked.path, picked.playbackKey);
      return picked;
    }
    const path = await openFileDialog({ filters: [MEDIA_FILTER] });
    if (path === null) return null;
    if (/\.(png|jpe?g)$/i.test(path)) return { path, report: null };
    if (!/\.(mp4|wav)$/i.test(path)) throw 'unsupported-media';
    const probe = mediaProbeResponder;
    if (!probe) throw 'media-backend-unavailable';
    return { path, report: await probe(path) };
  } catch (error) {
    const native = toNativeError(error);
    if (native.code === 'cancelled') return null;
    if (typeof error === 'string' && Object.hasOwn(MEDIA_ERRORS, error)) {
      throw new Error(MEDIA_ERRORS[error], { cause: error });
    }
    throw native;
  }
}

export interface SourcePreviewFrame {
  readonly startTick: number;
  readonly endTick: number;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** Clockwise transform to display the stored frame. */
  readonly rotation: number;
  readonly color: VideoColor;
  readonly nv12: Uint8Array;
}

const HEADER_BYTES = 32;
const MAX_PREVIEW_EDGE = 768;

function unpackPreview(data: ArrayBuffer): SourcePreviewFrame | null {
  if (data.byteLength === 0) return null;
  const invalid = new Error('The media backend returned an invalid preview frame.');
  if (data.byteLength < HEADER_BYTES) throw invalid;
  const header = new DataView(data);
  const startTick = Number(header.getBigInt64(0, true));
  const endTick = Number(header.getBigInt64(8, true));
  const width = header.getUint16(16, true);
  const height = header.getUint16(18, true);
  const sourceWidth = header.getUint16(20, true);
  const sourceHeight = header.getUint16(22, true);
  const rotation = header.getUint16(24, true);
  if (
    !Number.isSafeInteger(startTick) ||
    !Number.isSafeInteger(endTick) ||
    endTick <= startTick ||
    ![width, height].every((edge) => edge > 0 && edge <= MAX_PREVIEW_EDGE && edge % 2 === 0) ||
    width > sourceWidth ||
    height > sourceHeight ||
    data.byteLength !== HEADER_BYTES + width * height * 1.5 ||
    ![0, 90, 180, 270].includes(rotation)
  ) {
    throw invalid;
  }
  const color = videoColorFromMediaFoundation(
    header.getUint8(26),
    header.getUint8(27),
    header.getUint8(28),
  );
  return {
    startTick,
    endTick,
    width,
    height,
    sourceWidth,
    sourceHeight,
    rotation,
    color,
    nv12: new Uint8Array(data, HEADER_BYTES),
  };
}

type VideoPreviewResponder = (
  path: string,
  tick: Rational,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;
let videoPreviewResponder: VideoPreviewResponder | null = null;

/** Browser test hook for the Windows-only source frame decoder. */
export function setVideoPreviewResponder(responder: VideoPreviewResponder | null): void {
  videoPreviewResponder = responder;
}

async function decodePreview(path: string, tick: Rational, signal: AbortSignal) {
  if (!isNative()) {
    if (!videoPreviewResponder) throw new Error('Video preview requires the Windows app.');
    return unpackPreview(await videoPreviewResponder(path, tick, signal));
  }
  const requestId = crypto.randomUUID();
  const cancel = () => void invoke('video_preview_cancel', { requestId }).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return unpackPreview(
      await invoke<ArrayBuffer>('video_preview_seek', { path, tick, requestId }),
    );
  } catch (error) {
    if (error instanceof Error) throw error;
    if (error === 'permission-denied') {
      throw new Error('Relink this video in the Media Bin to allow preview.', { cause: error });
    }
    if (error === 'not-found')
      throw new Error('This video is missing. Relink it in the Media Bin.', { cause: error });
    if (error === 'media-backend-timeout')
      throw new Error('The video seek timed out.', { cause: error });
    if (typeof error === 'string' && Object.hasOwn(MEDIA_ERRORS, error)) {
      throw new Error(MEDIA_ERRORS[error], { cause: error });
    }
    throw toNativeError(error);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

interface PendingSeek {
  run: () => Promise<void>;
  reject: (error: NativeError) => void;
}

let seeking = false;
let pendingSeek: PendingSeek | undefined;

function startPendingSeek() {
  if (seeking || !pendingSeek) return;
  const { run } = pendingSeek;
  pendingSeek = undefined;
  seeking = true;
  void run().finally(() => {
    seeking = false;
    startPendingSeek();
  });
}

/** One frame in flight and one replaceable seek across source and project switches. */
export function seekVideoFrame(
  path: string,
  tick: Rational,
  signal: AbortSignal,
): Promise<SourcePreviewFrame | null> {
  return new Promise((resolve, reject) => {
    pendingSeek?.reject(new NativeError('cancelled'));
    pendingSeek = {
      reject,
      run: async () => {
        try {
          signal.throwIfAborted();
          const frame = await decodePreview(path, tick, signal);
          signal.throwIfAborted();
          resolve(frame);
        } catch (error) {
          reject(error);
        }
      },
    };
    startPendingSeek();
  });
}

/** Start the authorized native quick-cut job and bridge its progress and cancellation. */
export async function exportNativeVideo(
  request: VideoExportRequest,
  signal: AbortSignal,
  onProgress: (progress: VideoExportProgress) => void,
): Promise<void> {
  if (signal.aborted) throw new NativeError('cancelled');
  const requestId = crypto.randomUUID();
  const progress = new Channel<VideoExportProgress>();
  const cancel = () => void invoke('quick_export_cancel', { requestId }).catch(() => undefined);
  progress.onmessage = (value) => {
    if (signal.aborted) cancel();
    else onProgress(value);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await invoke('quick_export', { request: { ...request, requestId }, progress });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** The per-user app data directory (`VIRTUAL_APP_DATA_DIR` outside Tauri). */
export async function appDataDir(): Promise<string> {
  if (!isNative()) return VIRTUAL_APP_DATA_DIR;
  return call(() => tauriAppDataDir());
}
