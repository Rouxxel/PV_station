import { afterEach, describe, expect, it } from 'vitest';
import { NotYetSupportedError } from '../core/compositing/reference';
import { DEFAULT_PPI } from '../core/document/ops';
import {
  buffersOf,
  documentOf,
  groupLayer,
  pixelLayer,
  solidRgba,
} from '../test/fixtures/compositing/builders';
import {
  defaultExportName,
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

afterEach(() => {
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
    expect(failureTitle('open', 'photo.png')).toBe('CANNOT OPEN "photo.png"');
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
      title: 'CANNOT OPEN "broken.png"',
      reason: 'The image data is damaged or incomplete.',
    });
  });

  it('reports an unsupported file and a missing file', async () => {
    await writeFileAtomic('/docs/notes.txt', new TextEncoder().encode('hello'));
    answer('/docs/notes.txt');
    expect(await openImage()).toMatchObject({
      status: 'failed',
      title: 'CANNOT OPEN "notes.txt"',
      reason: 'The file is not a PNG, JPEG or WebP image.',
    });
    answer('/docs/gone.png');
    expect(await openImage()).toMatchObject({
      status: 'failed',
      title: 'CANNOT OPEN "gone.png"',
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
      title: 'CANNOT EXPORT "taken.png"',
      reason: 'Access to the file was denied.',
    });
  });

  it('reports layer kinds the compositor cannot export yet', async () => {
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
    expect(result).toMatchObject({ status: 'failed', title: 'CANNOT EXPORT "grouped.png"' });
  });
});
