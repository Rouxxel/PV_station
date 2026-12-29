import type { BufferId, Document } from '../core/document/types';
import { collectBuffers } from '../core/document/tree';
import { copyWorkerBuffers, runWorkerTask, transferBuffers } from '../core/workerTask';
import { ProjectFormatError, type LoadedProject } from '../core/project/format';
import { NotYetSupportedError } from '../core/compositing/reference';
import { ImageCodecError } from './imageCodec';
import {
  handleFileRequest,
  type FileResult,
  type FileWorkerRequest,
  type FileWorkerResponse,
  type FileWorkerError,
  type OpenedPixels,
  type ProjectInput,
} from './fileCodecs';
import type { ExportOptions } from './fileActions';

function rethrow({ message, ...error }: FileWorkerError): never {
  switch (error.kind) {
    case 'project':
      throw new ProjectFormatError(error.code, message);
    case 'image':
      throw new ImageCodecError(error.code, message);
    case 'unsupported':
      throw new NotYetSupportedError(error.code, error.layerId);
    case 'other':
      throw new Error(message);
  }
}

async function runFileRequest<K extends keyof FileResult>(
  request: Extract<FileWorkerRequest, { kind: K }>,
): Promise<FileResult[K]> {
  if (typeof Worker === 'undefined') return (await handleFileRequest(request)) as FileResult[K];

  let transfer: Transferable[];
  let owned: FileWorkerRequest;
  if ('bytes' in request) {
    owned = request;
    transfer = transferBuffers([request.bytes]);
  } else {
    const referenced = new Map<BufferId, Uint8Array | Uint8ClampedArray>();
    for (const id of collectBuffers(request.doc.layers)) {
      const pixels = request.buffers.get(id);
      if (pixels) referenced.set(id, pixels);
    }
    const buffers = await copyWorkerBuffers(referenced);
    // None of the file formats persist a selection.
    owned = { ...request, doc: { ...request.doc, selection: null }, buffers };
    transfer = transferBuffers(buffers.values());
  }
  const worker = new Worker(new URL('./projectSerialization.worker.ts', import.meta.url), {
    type: 'module',
  });
  const result = await runWorkerTask<FileWorkerRequest, FileWorkerResponse>(
    worker,
    owned,
    transfer,
  );
  if ('error' in result) rethrow(result.error);
  return result.value as FileResult[K];
}

export function serializeRecoveryProject(
  doc: Document,
  buffers: ProjectInput['buffers'],
  app: string,
): Promise<Uint8Array> {
  return runFileRequest<'serialize'>({ kind: 'serialize', doc, buffers, app, thumbnail: false });
}

export function serializeSavedProject(
  doc: Document,
  buffers: ProjectInput['buffers'],
  app: string,
): Promise<Uint8Array> {
  return runFileRequest<'serialize'>({ kind: 'serialize', doc, buffers, app, thumbnail: true });
}

/** The input is a disposable result of readFile; the worker takes ownership. */
export function openProjectBytes(bytes: Uint8Array): Promise<LoadedProject> {
  return runFileRequest<'open-project'>({ kind: 'open-project', bytes });
}

/** The input is a disposable result of readFile; the worker takes ownership. */
export function openImageBytes(bytes: Uint8Array, mime?: string): Promise<OpenedPixels> {
  return runFileRequest<'open-image'>({ kind: 'open-image', bytes, ...(mime ? { mime } : {}) });
}

export function exportDocumentBytes(
  doc: Document,
  buffers: ProjectInput['buffers'],
  options: ExportOptions,
): Promise<Uint8Array> {
  return runFileRequest<'export'>({ kind: 'export', doc, buffers, options });
}
