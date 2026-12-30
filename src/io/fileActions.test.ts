import { invoke, isTauri } from '@tauri-apps/api/core';
import { save as tauriSave } from '@tauri-apps/plugin-dialog';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotYetSupportedError } from '../core/compositing/reference';
import { DEFAULT_PPI } from '../core/document/ops';
import {
  buffersOf,
  documentOf,
  groupLayer,
  pixelLayer,
  solidRgba,
} from '../test/fixtures/compositing/builders';
import { ProjectFormatError } from '../core/project/format';
import {
  chooseFileToOpen,
  defaultExportName,
  defaultProjectName,
  downscaleRgba,
  isProjectPath,
  OPEN_FILE_FILTERS,
  openProject,
  projectThumbnail,
  samePath,
  saveProject,
  saveProjectAs,
  withProjectExtension,
  encodeDocument,
  exportImage,
  failureReason,
  failureTitle,
  fileNameOf,
  jpegQualityFactor,
  openImage,
  readImagePpi,
  stemOf,
  withExportExtension,
} from './fileActions';
import { encodePng, ImageCodecError } from './imageCodec';
import {
  NativeError,
  readFile,
  resetVirtualFileSystem,
  setDialogResponder,
  writeFileAtomic,
  type DialogRequest,
} from './native';
import { getPngPpi, setJpegPpi, setPngPpi } from './ppiMetadata';

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
}));

vi.mock('@tauri-apps/plugin-dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/plugin-dialog')>()),
  save: vi.fn(),
}));

afterEach(() => {
  vi.mocked(tauriSave).mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(isTauri).mockReset();
  resetVirtualFileSystem();
  setDialogResponder(null);
});

function answer(path: string | null, requests: DialogRequest[] = []): DialogRequest[] {
  setDialogResponder((request) => {
    requests.push(request);
    return path;
  });
  return requests;
}

/** A 2×1 document: one opaque red pixel and one half-transparent blue pixel. */
function smallDocument(ppi = 300) {
  const doc = { ...documentOf(2, 1, [pixelLayer('l1', { width: 2 })]), name: 'Poster', ppi };
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 128]);
  return { doc, buffers: buffersOf({ 'l1-pixels': pixels }) };
}

describe('file names', () => {
  it('takes the last segment of Windows and POSIX paths', () => {
    expect(fileNameOf('C:\\pics\\photo.png')).toBe('photo.png');
    expect(fileNameOf('/home/me/a.b.jpg')).toBe('a.b.jpg');
    expect(fileNameOf('plain.webp')).toBe('plain.webp');
  });

  it('strips only the last extension', () => {
    expect(stemOf('a.b.jpg')).toBe('a.b');
    expect(stemOf('photo')).toBe('photo');
    expect(stemOf('.png')).toBe('.png');
  });

  it('builds safe default export names', () => {
    expect(defaultExportName('Poster', 'png')).toBe('Poster.png');
    expect(defaultExportName('Poster', 'jpeg')).toBe('Poster.jpg');
    expect(defaultExportName('a/b:c?', 'png')).toBe('a-b-c-.png');
    expect(defaultExportName('  ', 'png')).toBe('Untitled.png');
  });

  it('appends the extension only when the path lacks one of the format', () => {
    expect(withExportExtension('C:\\out\\x', 'png')).toBe('C:\\out\\x.png');
    expect(withExportExtension('C:\\out\\x.PNG', 'png')).toBe('C:\\out\\x.PNG');
    expect(withExportExtension('/out/x.jpeg', 'jpeg')).toBe('/out/x.jpeg');
    expect(withExportExtension('/out/x.png', 'jpeg')).toBe('/out/x.png.jpg');
  });
});

describe('failure copy', () => {
  it('names the file in the title, or the action alone', () => {
    expect(failureTitle('open', 'Photo.png')).toEqual({ label: 'CANNOT OPEN', name: 'Photo.png' });
    expect(failureTitle('export', null)).toBe('CANNOT EXPORT FILE');
  });

  it('maps typed codes to fixed reasons and never echoes raw messages', () => {
    const secret = 'C:\\Users\\someone\\secret path';
    expect(failureReason('open', new ImageCodecError('CORRUPT_IMAGE', secret))).toBe(
      'The image data is damaged or incomplete.',
    );
    expect(failureReason('open', new ImageCodecError('UNSUPPORTED_FORMAT', secret))).toMatch(
      /not a PNG, JPEG or WebP/,
    );
    expect(failureReason('open', new ImageCodecError('TOO_LARGE', secret))).toMatch(/16384 px/);
    expect(failureReason('open', new NativeError('io-error'))).toBe('The file could not be read.');
    expect(failureReason('export', new NativeError('io-error'))).toBe(
      'The file could not be written.',
    );
    expect(failureReason('export', new NotYetSupportedError('GROUP', 'g1'))).toMatch(/groups/);
    expect(failureReason('open', new Error(secret))).toBe('The file could not be opened.');
  });
});

describe('jpegQualityFactor', () => {
  it('clamps to whole steps from 1 to 100', () => {
    expect(jpegQualityFactor(90)).toBe(0.9);
    expect(jpegQualityFactor(0)).toBe(0.01);
    expect(jpegQualityFactor(250)).toBe(1);
    expect(jpegQualityFactor(42.4)).toBe(0.42);
    expect(jpegQualityFactor(Number.NaN)).toBe(0.9);
  });
});

describe('readImagePpi', () => {
  const png = encodePng(new Uint8Array([1, 2, 3, 4]), 1, 1);

  it('reads PNG pHYs and falls back to the default', () => {
    expect(readImagePpi(setPngPpi(png, 300))).toBe(300);
    expect(readImagePpi(png)).toBe(DEFAULT_PPI);
  });

  it('reads JPEG JFIF density and ignores damaged or unknown data', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    expect(readImagePpi(setJpegPpi(jpeg, 240))).toBe(240);
    expect(readImagePpi(new Uint8Array([0xff, 0xd8, 0x00]))).toBe(DEFAULT_PPI);
    expect(readImagePpi(new Uint8Array([1, 2, 3]))).toBe(DEFAULT_PPI);
  });
});

describe('openImage', () => {
  it('asks for images and does nothing when cancelled', async () => {
    const requests = answer(null);
    expect(await openImage()).toEqual({ status: 'cancelled' });
    expect(requests).toEqual([
      {
        kind: 'open',
        multiple: false,
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      },
    ]);
  });

  it('reports a corrupt file by name only', async () => {
    await writeFileAtomic('C:\\pics\\broken.png', new Uint8Array([1, 2, 3, 4, 5]));
    answer('C:\\pics\\broken.png');
    expect(await openImage()).toEqual({
      status: 'failed',
      title: { label: 'CANNOT OPEN', name: 'broken.png' },
      reason: 'The image data is damaged or incomplete.',
    });
  });

  it('reports an unsupported file and a missing file', async () => {
    await writeFileAtomic('/docs/notes.txt', new TextEncoder().encode('hello'));
    answer('/docs/notes.txt');
    expect(await openImage()).toMatchObject({
      status: 'failed',
      title: { label: 'CANNOT OPEN', name: 'notes.txt' },
      reason: 'The file is not a PNG, JPEG or WebP image.',
    });
    answer('/docs/gone.png');
    expect(await openImage()).toMatchObject({
      status: 'failed',
      title: { label: 'CANNOT OPEN', name: 'gone.png' },
      reason: 'The file was not found.',
    });
  });
});

describe('exportImage', () => {
  it('offers <document>.png and writes a PNG carrying the document PPI', async () => {
    const { doc, buffers } = smallDocument(300);
    const requests = answer('/out/poster');
    const result = await exportImage(doc, buffers, { format: 'png', quality: 90 });
    expect(result).toEqual({ status: 'exported', path: '/out/poster.png' });
    expect(requests[0]).toEqual({
      kind: 'save',
      defaultPath: 'Poster.png',
      filters: [{ name: 'PNG image', extensions: ['png'] }],
    });
    const bytes = await readFile('/out/poster.png');
    expect(getPngPpi(bytes)).toBe(300);
    expect(bytes).toEqual(await encodeDocument(doc, buffers, { format: 'png', quality: 90 }));
  });

  it('does nothing when the save dialog is cancelled', async () => {
    const { doc, buffers } = smallDocument();
    answer(null);
    expect(await exportImage(doc, buffers, { format: 'png', quality: 90 })).toEqual({
      status: 'cancelled',
    });
    await expect(readFile('/out/poster.png')).rejects.toThrow(NativeError);
  });

  it('reports a failed write by file name', async () => {
    const { doc, buffers } = smallDocument();
    // Writing over a folder fails like it does natively.
    await writeFileAtomic('/out/taken.png/inside.txt', new Uint8Array([1]));
    answer('/out/taken.png');
    expect(await exportImage(doc, buffers, { format: 'png', quality: 90 })).toEqual({
      status: 'failed',
      title: { label: 'CANNOT EXPORT', name: 'taken.png' },
      reason: 'Access to the file was denied.',
    });
  });

  it('exports documents with grouped layers', async () => {
    const doc = {
      ...documentOf(1, 1, [groupLayer('g1', [pixelLayer('l1')])]),
      name: 'Grouped',
    };
    answer('/out/grouped.png');
    const result = await exportImage(
      doc,
      buffersOf({ 'l1-pixels': solidRgba(1, 1, [1, 2, 3, 255]) }),
      {
        format: 'png',
        quality: 90,
      },
    );
    expect(result).toEqual({ status: 'exported', path: '/out/grouped.png' });
  });
});

/** Two pixel layers (one with a mask, non-default opacity and blend) on a 3×2 document. */
function layeredDocument() {
  const doc = {
    ...documentOf(3, 2, [
      pixelLayer('base', { width: 3, height: 2 }),
      pixelLayer('top', {
        width: 2,
        height: 1,
        offsetX: 1,
        offsetY: 1,
        opacity: 0.5,
        blendMode: 'multiply',
        mask: { buffer: 'top-mask', enabled: true },
      }),
    ]),
    name: 'Layers',
    activeLayerId: 'top',
    selectedLayerIds: ['top'],
    guides: [{ id: 'g1', axis: 'y' as const, position: 1 }],
  };
  const buffers = buffersOf({
    'base-pixels': solidRgba(3, 2, [10, 20, 30, 255]),
    'top-pixels': new Uint8ClampedArray([200, 100, 0, 1, 0, 50, 250, 128]),
    'top-mask': Uint8Array.from([0, 1, 127, 128, 254, 255]),
  });
  return { doc, buffers };
}

describe('project paths', () => {
  it('recognises project files and adds the extension', () => {
    expect(isProjectPath('C:\\work\\a.PVS')).toBe(true);
    expect(isProjectPath('/x/a.png')).toBe(false);
    expect(withProjectExtension('/x/a')).toBe('/x/a.pvs');
    expect(withProjectExtension('/x/a.pvs')).toBe('/x/a.pvs');
    expect(defaultProjectName('a/b: c')).toBe('a-b- c.pvs');
  });

  it('compares Windows paths without case and separators, POSIX paths exactly', () => {
    expect(samePath('C:\\Work\\A.pvs', 'c:/work/a.pvs')).toBe(true);
    expect(samePath('/virtual/a.pvs', '/virtual/A.pvs')).toBe(false);
    expect(samePath('/virtual/a.pvs', '/virtual/a.pvs')).toBe(true);
  });
});

describe('chooseFileToOpen', () => {
  it('offers images and projects together first', async () => {
    const requests = answer('/virtual/a.pvs');
    expect(await chooseFileToOpen()).toEqual({ status: 'chosen', path: '/virtual/a.pvs' });
    expect(requests[0]?.filters).toEqual([...OPEN_FILE_FILTERS]);
    expect(OPEN_FILE_FILTERS[0]?.extensions).toEqual(['png', 'jpg', 'jpeg', 'webp', 'pvs']);
    answer(null);
    expect(await chooseFileToOpen()).toEqual({ status: 'cancelled' });
  });
});

describe('thumbnails', () => {
  it('box-filters to the longest side, weighting colour by alpha', () => {
    const pixels = new Uint8ClampedArray([
      255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0,
    ]);
    const small = downscaleRgba(pixels, 4, 1, 2);
    expect(small.width).toBe(2);
    expect(small.height).toBe(1);
    expect(Array.from(small.pixels)).toEqual([255, 0, 0, 128, 0, 255, 0, 128]);
    expect(downscaleRgba(pixels, 4, 1, 256).width).toBe(4);
  });

  it('composites grouped documents and scales large ones', () => {
    const doc = documentOf(2, 2, [groupLayer('g', [pixelLayer('p', { width: 2, height: 2 })])]);
    const grouped = projectThumbnail(
      doc,
      buffersOf({ 'p-pixels': solidRgba(2, 2, [9, 8, 7, 255]) }),
    );
    expect(grouped).toMatchObject({ width: 2, height: 2 });
    expect(Array.from(grouped!.pixels)).toEqual(Array.from(solidRgba(2, 2, [9, 8, 7, 255])));
    const big = documentOf(600, 300, [pixelLayer('l', { width: 600, height: 300 })]);
    const thumb = projectThumbnail(
      big,
      buffersOf({ 'l-pixels': solidRgba(600, 300, [1, 2, 3, 255]) }),
    );
    expect(thumb).toMatchObject({ width: 256, height: 128 });
  });
});

describe('Tauri photo file actions', () => {
  const longFolder = ['\\\\?\\C:\\写真 100%', ...Array(5).fill('長いフォルダー'.repeat(8))].join(
    '\\',
  );

  it('passes the extended Unicode project path to IPC for Save As, Open and Save', async () => {
    const { doc, buffers } = layeredDocument();
    const picked = longFolder + '\\編集 画像';
    const path = picked + '.pvs';
    expect(path.length).toBeGreaterThan(260);
    vi.mocked(isTauri).mockReturnValue(true);
    const ipc = vi.mocked(invoke);
    vi.mocked(tauriSave).mockResolvedValueOnce(picked);
    ipc.mockResolvedValueOnce(undefined);

    expect(await saveProjectAs(doc, buffers)).toEqual({
      status: 'saved',
      saved: { path, name: '編集 画像' },
    });
    expect(tauriSave).toHaveBeenCalledExactlyOnceWith({
      defaultPath: 'Layers.pvs',
      filters: [{ name: 'PV Station project', extensions: ['pvs'] }],
    });
    const bytes = ipc.mock.calls[0]?.[1];
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(ipc).toHaveBeenCalledExactlyOnceWith('write_file_atomic', bytes, {
      headers: { 'x-path': encodeURIComponent(path) },
    });

    ipc.mockResolvedValueOnce(bytes);
    expect(await openProject(path)).toMatchObject({
      status: 'opened',
      opened: { path, name: '編集 画像', project: { doc: { name: '編集 画像' } } },
    });
    expect(ipc).toHaveBeenLastCalledWith('read_file', { path });

    ipc.mockClear();
    ipc.mockRejectedValueOnce('io-error');
    expect(await saveProject(doc, buffers, path)).toEqual({
      status: 'failed',
      title: { label: 'CANNOT SAVE', name: '編集 画像.pvs' },
      reason: 'The file could not be written.',
    });
    expect(ipc).toHaveBeenCalledExactlyOnceWith('write_file_atomic', expect.any(Uint8Array), {
      headers: { 'x-path': encodeURIComponent(path) },
    });
  });

  it('passes encoded PNG bytes and the Unicode path to IPC and reports access denied', async () => {
    const { doc, buffers } = smallDocument();
    const picked = 'C:\\写真\\書き出し 100%\\合成';
    const path = picked + '.png';
    const options = { format: 'png', quality: 90 } as const;
    const expected = await encodeDocument(doc, buffers, options);
    vi.mocked(isTauri).mockReturnValue(true);
    const ipc = vi.mocked(invoke);
    vi.mocked(tauriSave).mockResolvedValueOnce(picked);
    ipc.mockRejectedValueOnce('permission-denied');

    expect(await exportImage(doc, buffers, options)).toEqual({
      status: 'failed',
      title: { label: 'CANNOT EXPORT', name: '合成.png' },
      reason: 'Access to the file was denied.',
    });
    expect(ipc).toHaveBeenCalledExactlyOnceWith('write_file_atomic', expected, {
      headers: { 'x-path': encodeURIComponent(path) },
    });
  });
});

describe('saveProject / openProject', () => {
  it('round-trips the layer tree and every buffer exactly under the file name', async () => {
    const { doc, buffers } = layeredDocument();
    const requests = answer('/virtual/out/Saved');
    const saved = await saveProject(doc, buffers, null);
    expect(saved).toEqual({
      status: 'saved',
      saved: { path: '/virtual/out/Saved.pvs', name: 'Saved' },
    });
    expect(requests[0]).toMatchObject({
      kind: 'save',
      defaultPath: 'Layers.pvs',
      filters: [{ name: 'PV Station project', extensions: ['pvs'] }],
    });

    const opened = await openProject('/virtual/out/Saved.pvs');
    if (opened.status !== 'opened') throw new Error(opened.reason);
    const { project } = opened.opened;
    expect(opened.opened.name).toBe('Saved');
    expect(project.doc).toEqual({ ...doc, name: 'Saved', selection: null });
    expect(project.thumbnail).toMatchObject({ width: 3, height: 2 });
    for (const [id, pixels] of buffers) {
      expect(Array.from(project.buffers.get(id) ?? [])).toEqual(Array.from(pixels));
    }
  });

  it('writes over a project path without asking, and asks for image paths', async () => {
    const { doc, buffers } = layeredDocument();
    const requests = answer('/virtual/b.pvs');
    expect((await saveProject(doc, buffers, '/virtual/a.pvs')).status).toBe('saved');
    expect(requests).toHaveLength(0);
    await readFile('/virtual/a.pvs');
    expect((await saveProject(doc, buffers, '/virtual/photo.png')).status).toBe('saved');
    expect(requests).toHaveLength(1);
    await readFile('/virtual/b.pvs');
    answer(null);
    expect(await saveProjectAs(doc, buffers)).toEqual({ status: 'cancelled' });
  });

  it('saves grouped documents with a CPU composite thumbnail', async () => {
    const doc = documentOf(2, 2, [groupLayer('g', [pixelLayer('p', { width: 2, height: 2 })])]);
    const buffers = buffersOf({ 'p-pixels': solidRgba(2, 2, [9, 9, 9, 255]) });
    expect((await saveProject(doc, buffers, '/virtual/g.pvs')).status).toBe('saved');
    const opened = await openProject('/virtual/g.pvs');
    if (opened.status !== 'opened') throw new Error(opened.reason);
    expect(opened.opened.project.thumbnail).toMatchObject({ width: 2, height: 2 });
  });

  it('reports write and format failures with the file name and a fixed reason', async () => {
    const { doc } = layeredDocument();
    const missing = await saveProject(doc, buffersOf({}), '/virtual/x.pvs');
    expect(missing).toMatchObject({
      status: 'failed',
      title: { label: 'CANNOT SAVE', name: 'x.pvs' },
    });
    expect(failureReason('save', new NativeError('io-error'))).toBe(
      'The file could not be written.',
    );

    await writeFileAtomic('/virtual/bad.pvs', new Uint8Array([1, 2, 3]));
    expect(await openProject('/virtual/bad.pvs')).toEqual({
      status: 'failed',
      title: { label: 'CANNOT OPEN', name: 'bad.pvs' },
      reason: 'FILE IS DAMAGED: it is not a readable PV Station project.',
    });
    expect(failureReason('open', new ProjectFormatError('UNSUPPORTED_VERSION', 'x'))).toMatch(
      /^NEWER FILE VERSION/,
    );
    expect(failureReason('open', new ProjectFormatError('MISSING_BUFFER', 'x'))).toMatch(
      /^MISSING LAYER DATA/,
    );
    expect(await openProject('/virtual/none.pvs')).toMatchObject({
      reason: 'The file was not found.',
    });
  });
});
