// Pure file operations shared by the worker and synchronous test hosts.
import {
  compositeDocument,
  NotYetSupportedError,
  type NotYetSupportedCode,
  type PixelBuffers,
} from '../core/compositing/reference';
import { DEFAULT_PPI } from '../core/document/ops';
import type { BufferId, Document } from '../core/document/types';
import {
  deserializeProject,
  MAX_THUMBNAIL_SIZE,
  ProjectFormatError,
  serializeProject,
  type LoadedProject,
  type PixelData,
  type ProjectFormatErrorCode,
  type RgbaImage,
} from '../core/project/format';
import {
  decodeImage,
  encodeJpeg,
  encodePng,
  ImageCodecError,
  sniffImageMime,
  type DecodedImage,
  type ImageCodecErrorCode,
} from './imageCodec';
import { getJpegPpi, getPngPpi, MAX_JPEG_PPI, setJpegPpi, setPngPpi } from './ppiMetadata';
import type { ExportOptions } from './fileActions';
import { pngCodec } from './pngCodecAdapter';

export const MIN_JPEG_QUALITY = 1;
export const MAX_JPEG_QUALITY = 100;
export const DEFAULT_JPEG_QUALITY = 90;

export function jpegQualityFactor(quality: number): number {
  const steps = Number.isFinite(quality) ? Math.round(quality) : DEFAULT_JPEG_QUALITY;
  return Math.min(MAX_JPEG_QUALITY, Math.max(MIN_JPEG_QUALITY, steps)) / 100;
}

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

export async function encodeDocumentPixels(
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
 * Box-filters straight RGBA8 down so the longest side is at most `maxSide` (never upscales).
 * Colours are averaged weighted by alpha, so transparent pixels do not darken edges.
 */
export function downscaleRgba(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  maxSide: number,
): RgbaImage {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  if (outW === width && outH === height) return { width, height, pixels: pixels.slice() };
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor((oy * height) / outH);
    const y1 = Math.max(y0 + 1, Math.floor(((oy + 1) * height) / outH));
    for (let ox = 0; ox < outW; ox++) {
      const x0 = Math.floor((ox * width) / outW);
      const x1 = Math.max(x0 + 1, Math.floor(((ox + 1) * width) / outW));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          const alpha = pixels[i + 3] ?? 0;
          r += (pixels[i] ?? 0) * alpha;
          g += (pixels[i + 1] ?? 0) * alpha;
          b += (pixels[i + 2] ?? 0) * alpha;
          a += alpha;
        }
      }
      const o = (oy * outW + ox) * 4;
      const count = (x1 - x0) * (y1 - y0);
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / count);
    }
  }
  return { width: outW, height: outH, pixels: out };
}

/**
 * The project thumbnail: the CPU composite (works without the GPU) scaled to at most
 * `MAX_THUMBNAIL_SIZE` px. Undefined for documents the CPU compositor cannot handle yet; those
 * are saved without a thumbnail.
 */
export function projectThumbnail(doc: Document, buffers: PixelBuffers): RgbaImage | undefined {
  try {
    const pixels = compositeDocument(doc, buffers).toStraightRgba8();
    return downscaleRgba(pixels, doc.width, doc.height, MAX_THUMBNAIL_SIZE);
  } catch (error) {
    if (error instanceof NotYetSupportedError) return undefined;
    throw error;
  }
}

export type ProjectInput = {
  doc: Document;
  buffers: ReadonlyMap<BufferId, PixelData>;
};

export type FileWorkerRequest =
  | ({ kind: 'serialize'; app: string; thumbnail: boolean } & ProjectInput)
  | ({ kind: 'export'; options: ExportOptions } & ProjectInput)
  | { kind: 'open-project'; bytes: Uint8Array }
  | { kind: 'open-image'; bytes: Uint8Array; mime?: string };

export type OpenedPixels = DecodedImage & { ppi: number };
export type FileResult = {
  serialize: Uint8Array;
  export: Uint8Array;
  'open-project': LoadedProject;
  'open-image': OpenedPixels;
};

export type FileWorkerError =
  | { kind: 'project'; code: ProjectFormatErrorCode; message: string }
  | { kind: 'image'; code: ImageCodecErrorCode; message: string }
  | { kind: 'unsupported'; code: NotYetSupportedCode; layerId: string; message: string }
  | { kind: 'other'; message: string };

export type FileWorkerResponse =
  { value: FileResult[keyof FileResult] } | { error: FileWorkerError };

export async function handleFileRequest(
  request: FileWorkerRequest,
): Promise<FileResult[keyof FileResult]> {
  switch (request.kind) {
    case 'serialize': {
      const { doc, buffers, app } = request;
      const thumbnail = request.thumbnail ? projectThumbnail(doc, buffers) : undefined;
      return serializeProject(doc, buffers, pngCodec, { app, ...(thumbnail ? { thumbnail } : {}) });
    }
    case 'export':
      return encodeDocumentPixels(request.doc, request.buffers, request.options);
    case 'open-project':
      return deserializeProject(request.bytes, pngCodec);
    case 'open-image': {
      const decoded = await decodeImage(request.bytes, request.mime);
      return { ...decoded, ppi: readImagePpi(request.bytes) };
    }
  }
}

export function fileWorkerError(error: unknown): FileWorkerError {
  if (error instanceof ProjectFormatError)
    return { kind: 'project', code: error.code, message: error.message };
  if (error instanceof ImageCodecError)
    return { kind: 'image', code: error.code, message: error.message };
  if (error instanceof NotYetSupportedError)
    return {
      kind: 'unsupported',
      code: error.code,
      layerId: error.layerId,
      message: error.message,
    };
  return { kind: 'other', message: error instanceof Error ? error.message : String(error) };
}
