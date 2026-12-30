import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import { pngCodec } from '../../io/pngCodecAdapter';

import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../adjustments/types';
import { createDocument } from '../document/ops';
import type {
  AdjustmentLayer,
  BufferId,
  Document,
  GroupLayer,
  Layer,
  PixelLayer,
} from '../document/types';
import {
  bufferPath,
  deserializeProject,
  MANIFEST_PATH,
  serializeProject,
  THUMBNAIL_PATH,
  type DecodedImage,
  type PngCodec,
  type ProjectFormatError,
  type ProjectFormatErrorCode,
} from './format';

// Deterministic stand-in for the PNG codec: "FAKE", kind byte, u32 width, u32 height, raw pixels.
const MAGIC = [0x46, 0x41, 0x4b, 0x45];

function fakeEncode(
  kind: 0 | 1,
  pixels: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(13 + pixels.length);
  out.set(MAGIC, 0);
  out[4] = kind;
  const view = new DataView(out.buffer);
  view.setUint32(5, width);
  view.setUint32(9, height);
  out.set(pixels, 13);
  return out;
}

const fakeCodec: PngCodec = {
  encodeRgba: (pixels, width, height) => Promise.resolve(fakeEncode(0, pixels, width, height)),
  encodeGray: (pixels, width, height) => Promise.resolve(fakeEncode(1, pixels, width, height)),
  decode(bytes): Promise<DecodedImage> {
    if (bytes.length < 13 || MAGIC.some((byte, index) => bytes[index] !== byte)) {
      return Promise.reject(new Error('not a fake image'));
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Promise.resolve({
      kind: bytes[4] === 0 ? 'rgba8' : 'alpha8',
      width: view.getUint32(5),
      height: view.getUint32(9),
      pixels: bytes.slice(13),
    });
  },
};

const DOC_W = 6;
const DOC_H = 4;

function base(
  id: string,
): Omit<PixelLayer, 'kind' | 'blendMode' | 'buffer' | 'width' | 'height' | 'offsetX' | 'offsetY'> {
  return {
    id,
    name: `Layer ${id}`,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
  };
}

const PHOTO_SOURCE = { buffer: 'buf-photo-source', width: 3, height: 2 };
const PHOTO_SOURCE_PATH = bufferPath(PHOTO_SOURCE.buffer);

function framedPhoto() {
  const photo = pixel('photo', 2, 1, {
    offsetX: -2,
    offsetY: 4.5,
    framing: {
      source: PHOTO_SOURCE,
      crop: { x: 0.25, y: 0, width: 1.5, height: 1 },
      panX: -1.25,
      panY: 0.5,
      zoom: 1.75,
    },
  });
  const doc = {
    ...createDocument({ id: 'doc-photo', name: 'Framed photo', width: DOC_W, height: DOC_H }),
    layers: [group('photos', [photo])],
    activeLayerId: photo.id,
    selectedLayerIds: [photo.id],
  };
  const buffers = new Map([
    [photo.buffer, new Uint8ClampedArray([7, 8, 9, 0, 10, 11, 12, 127])],
    [PHOTO_SOURCE.buffer, bytes(PHOTO_SOURCE.width * PHOTO_SOURCE.height * 4, 23)],
  ]);
  return { doc, buffers, photo };
}

function pixel(
  id: string,
  width: number,
  height: number,
  extra: Partial<PixelLayer> = {},
): PixelLayer {
  return {
    ...base(id),
    kind: 'pixel',
    blendMode: 'normal',
    buffer: `buf-${id}`,
    width,
    height,
    offsetX: 0,
    offsetY: 0,
    ...extra,
  };
}

function adjustmentLayer(
  id: string,
  adjustment: AdjustmentLayer['adjustment'],
  extra: Partial<AdjustmentLayer> = {},
): AdjustmentLayer {
  return { ...base(id), kind: 'adjustment', blendMode: 'normal', adjustment, ...extra };
}

function group(id: string, children: Layer[], extra: Partial<GroupLayer> = {}): GroupLayer {
  return {
    ...base(id),
    kind: 'group',
    blendMode: 'pass-through',
    children,
    collapsed: false,
    ...extra,
  };
}

function bytes(length: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(length);
  for (let index = 0; index < length; index++) out[index] = (index * 37 + seed * 11) & 255;
  return out;
}

function maskBytes(seed: number): Uint8Array {
  const out = new Uint8Array(DOC_W * DOC_H);
  for (let index = 0; index < out.length; index++) out[index] = (index * 53 + seed) & 255;
  return out;
}

/** Nested groups, clipping, masks, all four adjustment types and guides. */
function fixture(): { doc: Document; buffers: Map<BufferId, Uint8ClampedArray | Uint8Array> } {
  const hsl = defaultHslParams();
  hsl.master.hue = -45;
  hsl.ranges.blues.saturation = 33.5;
  const curves = defaultCurvesParams();
  curves.rgb = [
    { x: 0, y: 10 },
    { x: 128, y: 140 },
    { x: 255, y: 250 },
  ];
  const levels = defaultLevelsParams();
  levels.g = { inBlack: 10, inWhite: 11, gamma: 2.5, outBlack: 5, outWhite: 200 };
  const exposure = { ...defaultExposureParams(), exposure: -20, offset: 0.25, gamma: 0.5 };

  const layers: Layer[] = [
    pixel('bg', DOC_W, DOC_H),
    group('outer', [
      pixel('base', 3, 2, {
        offsetX: 1.5,
        offsetY: -2,
        mask: { buffer: 'mask-base', enabled: false },
      }),
      pixel('clip1', 2, 2, { clipped: true, blendMode: 'multiply', opacity: 0.5 }),
      adjustmentLayer('clip-hsl', { type: 'hsl', params: hsl }, { clipped: true }),
      group(
        'inner',
        [
          adjustmentLayer('curves', { type: 'curves', params: curves }, { blendMode: 'screen' }),
          adjustmentLayer('levels', { type: 'levels', params: levels }, { visible: false }),
        ],
        { blendMode: 'normal', collapsed: true, mask: { buffer: 'mask-inner', enabled: true } },
      ),
    ]),
    adjustmentLayer(
      'exposure',
      { type: 'exposure', params: exposure },
      { locked: true, opacity: 0.25 },
    ),
  ];
  const doc: Document = {
    ...createDocument({ id: 'doc-1', name: 'Fixture', width: DOC_W, height: DOC_H, ppi: 300 }),
    layers,
    activeLayerId: 'clip1',
    selectedLayerIds: ['base', 'clip1'],
    guides: [
      { id: 'g1', axis: 'x', position: 2.25 },
      { id: 'g2', axis: 'y', position: 3 },
    ],
    guidesLocked: true,
  };
  const buffers = new Map<BufferId, Uint8ClampedArray | Uint8Array>([
    ['buf-bg', bytes(DOC_W * DOC_H * 4, 1)],
    ['buf-base', bytes(3 * 2 * 4, 2)],
    ['buf-clip1', bytes(2 * 2 * 4, 3)],
    ['mask-base', maskBytes(4)],
    ['mask-inner', maskBytes(5)],
  ]);
  return { doc, buffers };
}

/** Compression method of every entry (0 = stored, 8 = deflate), in archive order. */
function entryMethods(archive: Uint8Array): [string, number][] {
  const methods: [string, number][] = [];
  unzipSync(archive, {
    filter: (file) => {
      methods.push([file.name, file.compression]);
      return false;
    },
  });
  return methods;
}

function rezip(archive: Uint8Array, edit: (files: Record<string, Uint8Array>) => void): Uint8Array {
  const files = unzipSync(archive);
  edit(files);
  const zippable: Zippable = {};
  for (const [name, data] of Object.entries(files)) zippable[name] = data;
  return zipSync(zippable);
}

function editManifest(
  archive: Uint8Array,
  edit: (manifest: Record<string, unknown>) => void,
): Uint8Array {
  return rezip(archive, (files) => {
    const manifest = JSON.parse(strFromU8(files[MANIFEST_PATH]!)) as Record<string, unknown>;
    edit(manifest);
    files[MANIFEST_PATH] = strToU8(JSON.stringify(manifest));
  });
}

async function expectFormatError(
  promise: Promise<unknown>,
  code: ProjectFormatErrorCode,
  message?: string | RegExp,
): Promise<void> {
  const error = (await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )) as ProjectFormatError | undefined;
  expect(error?.name).toBe('ProjectFormatError');
  expect(error?.code).toBe(code);
  if (message !== undefined) expect(error?.message).toMatch(message);
}

async function savedFixture(): Promise<Uint8Array> {
  const { doc, buffers } = fixture();
  return serializeProject(doc, buffers, fakeCodec, { app: 'PV Station 0.1.0' });
}

describe('serializeProject / deserializeProject', () => {
  it('round-trips editable text, its placement and the exact stored RGBA pixels', async () => {
    const { doc, buffers } = fixture();
    const title = pixel('title', 2, 2, {
      offsetX: -1,
      offsetY: 1.5,
      text: {
        text: 'Caf? ??\n<new line>',
        fontFamily: 'Space Grotesk',
        fontSize: 24.5,
        color: [12, 34, 56, 235],
        alignment: 'center',
        background: { color: [250, 240, 230, 128], padding: 3.5 },
      },
    });
    const pixels = new Uint8ClampedArray([1, 2, 3, 0, 3, 4, 5, 128, 6, 7, 8, 255, 9, 0, 1, 64]);
    doc.layers.push(title);
    doc.activeLayerId = title.id;
    doc.selectedLayerIds = [title.id];
    buffers.set(title.buffer, pixels);

    const archive = await serializeProject(doc, buffers, pngCodec, { app: 'test' });
    const loaded = await deserializeProject(archive, pngCodec);
    expect(loaded.doc).toStrictEqual(doc);
    expect(loaded.buffers).toStrictEqual(buffers);
  });
  it('round-trips a framed photo with its original and displayed RGBA pixels', async () => {
    const { doc, buffers } = framedPhoto();
    const archive = await serializeProject(doc, buffers, pngCodec, { app: 'test' });
    const loaded = await deserializeProject(archive, pngCodec);

    expect(loaded.doc).toStrictEqual(doc);
    expect(loaded.buffers).toStrictEqual(buffers);
  });

  it('round-trips legacy layers and buffers without adding framing', async () => {
    const { doc, buffers } = fixture();
    const archive = await serializeProject(doc, buffers, fakeCodec, { app: 'PV Station 0.1.0' });
    const loaded = await deserializeProject(archive, fakeCodec);

    expect(loaded.doc).toEqual(doc);
    expect(loaded.thumbnail).toBeUndefined();
    expect([...loaded.buffers.keys()].sort()).toEqual([...buffers.keys()].sort());
    for (const [bufferId, original] of buffers) {
      const restored = loaded.buffers.get(bufferId)!;
      expect(restored.constructor).toBe(original.constructor);
      expect(Array.from(restored)).toEqual(Array.from(original));
    }
  });

  it('drops the selection but keeps the layer selection', async () => {
    const { doc, buffers } = fixture();
    const withSelection: Document = {
      ...doc,
      selection: {
        width: DOC_W,
        height: DOC_H,
        alpha: new Uint8Array(DOC_W * DOC_H).fill(255),
        bounds: { x: 0, y: 0, width: DOC_W, height: DOC_H },
      },
    };
    const archive = await serializeProject(withSelection, buffers, fakeCodec, { app: 'test' });
    const manifest = JSON.parse(strFromU8(unzipSync(archive)[MANIFEST_PATH]!)) as {
      document: Record<string, unknown>;
    };
    expect(manifest.document).not.toHaveProperty('selection');
    const loaded = await deserializeProject(archive, fakeCodec);
    expect(loaded.doc.selection).toBeNull();
    expect(loaded.doc.selectedLayerIds).toEqual(['base', 'clip1']);
    expect(loaded.doc.activeLayerId).toBe('clip1');
  });

  it('writes the manifest deflated and the images stored, in a fixed order', async () => {
    const { doc, buffers } = fixture();
    const thumbnail = { width: 3, height: 2, pixels: bytes(3 * 2 * 4, 9) };
    const archive = await serializeProject(doc, buffers, fakeCodec, { app: 'test', thumbnail });
    expect(entryMethods(archive)).toEqual([
      [MANIFEST_PATH, 8],
      [THUMBNAIL_PATH, 0],
      [bufferPath('buf-bg'), 0],
      [bufferPath('buf-base'), 0],
      [bufferPath('mask-base'), 0],
      [bufferPath('buf-clip1'), 0],
      [bufferPath('mask-inner'), 0],
    ]);
    const loaded = await deserializeProject(archive, fakeCodec);
    expect(loaded.thumbnail).toEqual(thumbnail);
  });

  it('writes the manifest shape from the format specification', async () => {
    const manifest = JSON.parse(
      strFromU8(unzipSync(await savedFixture())[MANIFEST_PATH]!),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({ format: 'pvs', version: 1, app: 'PV Station 0.1.0' });
    expect(manifest.buffers).toEqual({
      'buf-bg': { path: 'buffers/buf-bg.png', kind: 'rgba8', width: DOC_W, height: DOC_H },
      'buf-base': { path: 'buffers/buf-base.png', kind: 'rgba8', width: 3, height: 2 },
      'mask-base': { path: 'buffers/mask-base.png', kind: 'alpha8', width: DOC_W, height: DOC_H },
      'buf-clip1': { path: 'buffers/buf-clip1.png', kind: 'rgba8', width: 2, height: 2 },
      'mask-inner': { path: 'buffers/mask-inner.png', kind: 'alpha8', width: DOC_W, height: DOC_H },
    });
  });

  it('produces byte-identical archives for the same input', async () => {
    expect(Array.from(await savedFixture())).toEqual(Array.from(await savedFixture()));
  });

  it('ignores unreferenced files, unreferenced manifest entries and unknown fields', async () => {
    const archive = editManifest(
      rezip(await savedFixture(), (files) => {
        files['buffers/orphan.png'] = strToU8('garbage');
        files['notes.txt'] = strToU8('hello');
      }),
      (manifest) => {
        manifest.futureField = { anything: true };
        (manifest.buffers as Record<string, unknown>).orphan = {
          path: 'buffers/orphan.png',
          kind: 'rgba8',
          width: 1,
          height: 1,
        };
        (manifest.document as Record<string, unknown>).extra = 42;
      },
    );
    const loaded = await deserializeProject(archive, fakeCodec);
    expect(loaded.doc).toEqual(fixture().doc);
    expect(loaded.buffers.has('orphan')).toBe(false);
  });

  it('drops an unreadable thumbnail instead of failing', async () => {
    const archive = rezip(await savedFixture(), (files) => {
      files[THUMBNAIL_PATH] = strToU8('not an image');
    });
    const loaded = await deserializeProject(archive, fakeCodec);
    expect(loaded.thumbnail).toBeUndefined();
  });

  it('rejects missing or short original pixels and invalid framing when saving', async () => {
    const { doc, buffers, photo } = framedPhoto();
    const missing = new Map(buffers);
    missing.delete(PHOTO_SOURCE.buffer);
    await expectFormatError(
      serializeProject(doc, missing, fakeCodec, { app: 'test' }),
      'MISSING_BUFFER',
      PHOTO_SOURCE_PATH,
    );

    const short = new Map(buffers).set(PHOTO_SOURCE.buffer, new Uint8ClampedArray(4));
    await expectFormatError(
      serializeProject(doc, short, fakeCodec, { app: 'test' }),
      'BUFFER_SIZE_MISMATCH',
      PHOTO_SOURCE.buffer,
    );

    photo.framing!.zoom = Infinity;
    await expectFormatError(
      serializeProject(doc, buffers, fakeCodec, { app: 'test' }),
      'BAD_MANIFEST',
      'framing.zoom',
    );
  });

  it('rejects a source shared with its own display buffer when saving', async () => {
    const { doc, buffers, photo } = framedPhoto();
    photo.framing!.source = { buffer: photo.buffer, width: photo.width, height: photo.height };
    await expectFormatError(
      serializeProject(doc, buffers, fakeCodec, { app: 'test' }),
      'BAD_MANIFEST',
      /buf-photo.*display buffer/,
    );
  });

  it('refuses to save documents that could not be reopened', async () => {
    const { doc, buffers } = fixture();
    const missing = new Map(buffers);
    missing.delete('mask-inner');
    await expectFormatError(
      serializeProject(doc, missing, fakeCodec, { app: 'test' }),
      'MISSING_BUFFER',
      /mask-inner/,
    );

    const short = new Map(buffers).set('buf-base', new Uint8ClampedArray(4));
    await expectFormatError(
      serializeProject(doc, short, fakeCodec, { app: 'test' }),
      'BUFFER_SIZE_MISMATCH',
    );

    const invalid: Document = { ...doc, layers: [pixel('x', 1, 1, { clipped: true })] };
    await expectFormatError(
      serializeProject(invalid, new Map([['buf-x', new Uint8ClampedArray(4)]]), fakeCodec, {
        app: 'test',
      }),
      'INVARIANT_VIOLATION',
    );

    await expect(
      serializeProject(doc, buffers, fakeCodec, {
        app: 'test',
        thumbnail: { width: 257, height: 1, pixels: new Uint8ClampedArray(257 * 4) },
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe('deserializeProject errors', () => {
  it('rejects missing or mismatched framing source entries before decoding pixels', async () => {
    const { doc, buffers } = framedPhoto();
    const archive = await serializeProject(doc, buffers, fakeCodec, { app: 'test' });
    const decode = vi.fn(fakeCodec.decode);
    const codec: PngCodec = { ...fakeCodec, decode };

    const missingEntry = editManifest(archive, (manifest) => {
      delete (manifest.buffers as Record<string, unknown>)[PHOTO_SOURCE.buffer];
    });
    await expectFormatError(
      deserializeProject(missingEntry, codec),
      'MISSING_BUFFER',
      PHOTO_SOURCE_PATH,
    );

    const wrongShape = editManifest(archive, (manifest) => {
      const entries = manifest.buffers as Record<string, { width: number }>;
      entries[PHOTO_SOURCE.buffer]!.width += 1;
    });
    await expectFormatError(
      deserializeProject(wrongShape, codec),
      'BUFFER_SIZE_MISMATCH',
      PHOTO_SOURCE_PATH,
    );
    expect(decode).not.toHaveBeenCalled();
  });

  it('rejects a source shared with another layer’s display buffer', async () => {
    const { doc, buffers } = framedPhoto();
    const archive = await serializeProject(doc, buffers, fakeCodec, { app: 'test' });
    const aliased = editManifest(archive, (manifest) => {
      const document = manifest.document as { layers: Layer[] };
      document.layers.unshift(
        pixel('other', PHOTO_SOURCE.width, PHOTO_SOURCE.height, { buffer: PHOTO_SOURCE.buffer }),
      );
    });
    await expectFormatError(
      deserializeProject(aliased, fakeCodec),
      'BAD_MANIFEST',
      /buf-photo-source.*display buffer/,
    );
  });

  it('rejects a missing source PNG or an unexpected decoded size or kind', async () => {
    const { doc, buffers } = framedPhoto();
    const archive = await serializeProject(doc, buffers, fakeCodec, { app: 'test' });

    const missingFile = rezip(archive, (files) => {
      delete files[PHOTO_SOURCE_PATH];
    });
    await expectFormatError(
      deserializeProject(missingFile, fakeCodec),
      'MISSING_BUFFER',
      PHOTO_SOURCE_PATH,
    );

    const wrongSize = rezip(archive, (files) => {
      // Keep the same byte length while swapping the intrinsic dimensions.
      files[PHOTO_SOURCE_PATH] = fakeEncode(0, buffers.get(PHOTO_SOURCE.buffer)!, 2, 3);
    });
    await expectFormatError(
      deserializeProject(wrongSize, fakeCodec),
      'BUFFER_SIZE_MISMATCH',
      PHOTO_SOURCE_PATH,
    );

    const wrongKind = rezip(archive, (files) => {
      files[PHOTO_SOURCE_PATH] = fakeEncode(1, new Uint8Array(6), 3, 2);
    });
    await expectFormatError(
      deserializeProject(wrongKind, fakeCodec),
      'BAD_BUFFER',
      PHOTO_SOURCE_PATH,
    );
  });

  it('rejects bytes that are not a ZIP archive', async () => {
    await expectFormatError(
      deserializeProject(strToU8('definitely not a zip'), fakeCodec),
      'NOT_A_ZIP',
    );
    await expectFormatError(deserializeProject(new Uint8Array(0), fakeCodec), 'NOT_A_ZIP');
  });

  it('rejects an archive without a manifest', async () => {
    const archive = zipSync({ 'other.json': strToU8('{}') });
    await expectFormatError(deserializeProject(archive, fakeCodec), 'MISSING_MANIFEST');
  });

  it('rejects a malformed manifest', async () => {
    const archive = rezip(await savedFixture(), (files) => {
      files[MANIFEST_PATH] = strToU8('{"format": "pvs", "version": 1,');
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'BAD_MANIFEST',
      /not valid JSON/,
    );
  });

  it('rejects an archive with invalid editable text before decoding pixel data', async () => {
    const archive = editManifest(await savedFixture(), (manifest) => {
      const document = manifest.document as { layers: Record<string, unknown>[] };
      document.layers[0]!.text = {
        text: 'Title',
        fontFamily: 'Space Grotesk',
        fontSize: 0,
        color: [0, 0, 0, 255],
        alignment: 'left',
      };
    });
    const decode = vi.fn(fakeCodec.decode);
    const codec: PngCodec = { ...fakeCodec, decode };
    await expectFormatError(
      deserializeProject(archive, codec),
      'BAD_MANIFEST',
      'document.layers[0].text.fontSize',
    );
    expect(decode).not.toHaveBeenCalled();
  });

  it('rejects a newer format version', async () => {
    const archive = editManifest(await savedFixture(), (manifest) => {
      manifest.version = 2;
      manifest.document = 'a shape from the future';
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'UNSUPPORTED_VERSION',
      /version 2/,
    );
  });

  it('names the file when a buffer entry is missing from the manifest', async () => {
    const archive = editManifest(await savedFixture(), (manifest) => {
      delete (manifest.buffers as Record<string, unknown>)['mask-inner'];
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'MISSING_BUFFER',
      'buffers/mask-inner.png',
    );
  });

  it('names the file when a buffer file is missing from the archive', async () => {
    const archive = rezip(await savedFixture(), (files) => {
      delete files['buffers/buf-clip1.png'];
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'MISSING_BUFFER',
      'buffers/buf-clip1.png',
    );
  });

  it('rejects a manifest entry whose size disagrees with the layer', async () => {
    const archive = editManifest(await savedFixture(), (manifest) => {
      const entries = manifest.buffers as Record<string, { width: number }>;
      entries['buf-base']!.width = 4;
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'BUFFER_SIZE_MISMATCH',
      /buf-base/,
    );
  });

  it('rejects an image whose decoded size disagrees with the manifest', async () => {
    const archive = rezip(await savedFixture(), (files) => {
      files['buffers/buf-base.png'] = fakeEncode(0, new Uint8Array(2 * 2 * 4), 2, 2);
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'BUFFER_SIZE_MISMATCH',
      'buffers/buf-base.png',
    );
  });

  it('rejects an image that cannot be decoded or has the wrong kind', async () => {
    const corrupt = rezip(await savedFixture(), (files) => {
      files['buffers/buf-bg.png'] = strToU8('corrupt');
    });
    await expectFormatError(
      deserializeProject(corrupt, fakeCodec),
      'BAD_BUFFER',
      'buffers/buf-bg.png',
    );

    const wrongKind = rezip(await savedFixture(), (files) => {
      files['buffers/mask-base.png'] = fakeEncode(0, new Uint8Array(DOC_W * DOC_H), DOC_W, DOC_H);
    });
    await expectFormatError(
      deserializeProject(wrongKind, fakeCodec),
      'BAD_BUFFER',
      'buffers/mask-base.png',
    );
  });

  it('rejects a document that breaks the model invariants', async () => {
    const archive = editManifest(await savedFixture(), (manifest) => {
      const document = manifest.document as { layers: Record<string, unknown>[] };
      document.layers[0]!.clipped = true;
    });
    await expectFormatError(
      deserializeProject(archive, fakeCodec),
      'INVARIANT_VIOLATION',
      /bottom layer/,
    );
  });
});
