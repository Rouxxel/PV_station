import { describe, expect, it } from 'vitest';

import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../adjustments/types';
import { EXTENDED_ADJUSTMENT_CASES } from '../../test/fixtures/adjustments/extendedCases';
import type { Document, PixelLayerFraming, TextLayerData } from '../document/types';
import {
  assertDocumentInvariants,
  parseManifest,
  ProjectFormatError,
  type ProjectFormatErrorCode,
} from './validate';

type Json = Record<string, unknown>;

function validManifest(): Json {
  return {
    format: 'pvs',
    version: 1,
    app: 'PV Station 0.1.0',
    document: {
      id: 'doc',
      name: 'Untitled',
      width: 4,
      height: 3,
      ppi: 72,
      layers: [
        {
          id: 'px',
          name: 'Pixels',
          kind: 'pixel',
          visible: true,
          locked: false,
          opacity: 1,
          mask: { buffer: 'm1', enabled: true },
          clipped: false,
          blendMode: 'normal',
          buffer: 'b1',
          width: 4,
          height: 3,
          offsetX: 0,
          offsetY: 0,
        },
        {
          id: 'grp',
          name: 'Group',
          kind: 'group',
          visible: true,
          locked: false,
          opacity: 0.5,
          mask: null,
          clipped: false,
          blendMode: 'pass-through',
          collapsed: false,
          children: [
            adjustmentJson('hsl', { type: 'hsl', params: defaultHslParams() }),
            adjustmentJson('curves', { type: 'curves', params: defaultCurvesParams() }),
            adjustmentJson('levels', { type: 'levels', params: defaultLevelsParams() }),
            adjustmentJson('exposure', { type: 'exposure', params: defaultExposureParams() }),
          ],
        },
      ],
      activeLayerId: 'px',
      selectedLayerIds: ['px'],
      guides: [{ id: 'g', axis: 'y', position: 1.5 }],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    },
    buffers: {
      b1: { path: 'buffers/b1.png', kind: 'rgba8', width: 4, height: 3 },
      m1: { path: 'buffers/m1.png', kind: 'alpha8', width: 4, height: 3 },
    },
  };
}

function adjustmentJson(id: string, adjustment: unknown): Json {
  return {
    id,
    name: id,
    kind: 'adjustment',
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    blendMode: 'normal',
    adjustment,
  };
}

/** Follows a dotted path (numeric segments index arrays) and returns the parent and key. */
function at(root: Json, path: string): [Json, string] {
  const keys = path.split('.');
  const last = keys.pop()!;
  let node: unknown = root;
  for (const key of keys) node = (node as Json)[key];
  return [node as Json, last];
}

function withValue(path: string, value: unknown): Json {
  const manifest = validManifest();
  const [parent, key] = at(manifest, path);
  if (value === undefined) delete parent[key];
  else parent[key] = value;
  return manifest;
}

function errorOf(run: () => unknown): ProjectFormatError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectFormatError);
    return error as ProjectFormatError;
  }
  throw new Error('expected a ProjectFormatError');
}

function expectCode(manifest: unknown, code: ProjectFormatErrorCode): ProjectFormatError {
  const error = errorOf(() => parseManifest(manifest));
  expect(error.code).toBe(code);
  return error;
}

const EDITABLE_TEXT: TextLayerData = {
  text: 'Title\nSubtitle',
  fontFamily: 'Space Grotesk',
  fontSize: 16.5,
  color: [0, 64, 128, 255],
  alignment: 'left',
};

function photoFraming(): PixelLayerFraming {
  return {
    source: { buffer: 'original', width: 6, height: 5 },
    crop: { x: -0.5, y: 1.25, width: 4, height: 3.5 },
    panX: 2.75,
    panY: -1.25,
    zoom: 1.5,
  };
}

describe('parseManifest', () => {
  it('keeps layer-local photo framing and drops unknown framing fields', () => {
    const framing = photoFraming();
    const manifest = withValue('document.layers.0.framing', {
      ...framing,
      source: { ...framing.source, extra: true },
      extra: true,
    });
    expect(parseManifest(manifest).document.layers[0]).toHaveProperty('framing', framing);
  });

  it.each([
    ['', null],
    ['.source', []],
    ['.source.buffer', ''],
    ['.source.width', 0],
    ['.source.width', 1.25],
    ['.source.height', Infinity],
    ['.crop', null],
    ['.crop.x', -Infinity],
    ['.crop.y', '1'],
    ['.crop.width', 0],
    ['.crop.height', -1],
    ['.crop.height', NaN],
    ['.panX', NaN],
    ['.panY', Infinity],
    ['.zoom', 0],
    ['.zoom', -0.5],
    ['.zoom', Infinity],
  ])('rejects malformed framing%s = %j', (suffix, value) => {
    const framingPath = 'document.layers.0.framing';
    const manifest = withValue(framingPath, photoFraming());
    const [parent, key] = at(manifest, framingPath + suffix);
    parent[key] = value;
    expect(expectCode(manifest, 'BAD_MANIFEST').message).toContain(
      `document.layers[0].framing${suffix}`,
    );
  });

  it('rejects framing on a group', () => {
    const manifest = withValue('document.layers.1.framing', photoFraming());
    expect(expectCode(manifest, 'BAD_MANIFEST').message).toContain('document.layers[1].framing');
  });

  it('accepts a valid manifest and returns only known fields', () => {
    const manifest = validManifest();
    manifest.extra = 'ignored';
    (manifest.document as Json).selection = null;
    const parsed = parseManifest(manifest);
    expect(parsed).not.toHaveProperty('extra');
    expect(parsed.document).not.toHaveProperty('selection');
    expect(parsed.document.layers[0]).not.toHaveProperty('text');
    expect(parsed.document.layers[0]).not.toHaveProperty('framing');
    const expected = validManifest();
    expect(parsed.document).toEqual(expected.document);
    expect({ ...parsed.buffers }).toEqual(expected.buffers);
  });

  it('accepts plain text without a background box and drops unknown metadata fields', () => {
    const text = { ...EDITABLE_TEXT, text: '' };
    const manifest = withValue('document.layers.0.text', { ...text, extra: true });
    expect(parseManifest(manifest).document.layers[0]).toHaveProperty('text', text);
  });

  it.each([
    ['', null, ''],
    ['', [], ''],
    ['.text', 8, '.text'],
    ['.fontFamily', '  ', '.fontFamily'],
    ['.fontSize', 0, '.fontSize'],
    ['.fontSize', -12, '.fontSize'],
    ['.fontSize', 16385, '.fontSize'],
    ['.fontSize', Infinity, '.fontSize'],
    ['.fontSize', '12', '.fontSize'],
    ['.alignment', 'justify', '.alignment'],
    ['.alignment', undefined, '.alignment'],
    ['.color', '#ffffff', '.color'],
    ['.color', [1, 2, 3], '.color'],
    ['.color', [1, 2, 3, 256], '.color[3]'],
    ['.color', [-1, 2, 3, 255], '.color[0]'],
    ['.color', [1, 2.5, 3, 255], '.color[1]'],
    ['.background', null, '.background'],
    ['.background', { color: [0, 0, 0, -1], padding: 2 }, '.background.color[3]'],
    ['.background', { color: [0, 0, 0, 128], padding: -1 }, '.background.padding'],
    ['.background', { color: [0, 0, 0, 128] }, '.background.padding'],
  ])('rejects malformed editable text%s = %j', (suffix, value, errorSuffix) => {
    const textPath = 'document.layers.0.text';
    const manifest = withValue(textPath, { ...EDITABLE_TEXT });
    const [parent, key] = at(manifest, textPath + suffix);
    if (value === undefined) delete parent[key];
    else parent[key] = value;
    expect(expectCode(manifest, 'BAD_MANIFEST').message).toContain(
      `document.layers[0].text${errorSuffix}`,
    );
  });

  it('rejects editable text metadata on a group', () => {
    const manifest = withValue('document.layers.1.text', EDITABLE_TEXT);
    expect(expectCode(manifest, 'BAD_MANIFEST').message).toContain('document.layers[1].text');
  });

  it('accepts all extended adjustments alongside the original types in a nested v1 project', () => {
    const manifest = validManifest();
    const [group, key] = at(manifest, 'document.layers.1.children');
    const children = group[key] as Json[];
    const extended = Object.values(EXTENDED_ADJUSTMENT_CASES).map(({ adjustment }) =>
      adjustmentJson(adjustment.type, adjustment),
    );
    const [root, index] = at(manifest, 'document.layers.1');
    const containingGroup = root[index] as Json;
    children.push({ ...containingGroup, id: 'nested', children: extended });
    expect(parseManifest(manifest).document).toEqual(manifest.document);
  });

  it.each([
    ['contrast', { amount: -101 }, 'amount'],
    ['highlights', { amount: 101 }, 'amount'],
    ['shadows', { amount: '50' }, 'amount'],
    ['lux', { amount: -1 }, 'amount'],
    ['warmth', { amount: Number.NaN }, 'amount'],
    ['tint', { amount: Infinity }, 'amount'],
    ['splitTone', { shadowHue: 361 }, 'shadowHue'],
    ['splitTone', { shadowHue: 0, shadowAmount: 0, highlightHue: 45 }, 'highlightAmount'],
    ['fade', {}, 'amount'],
    ['vignette', { amount: -1 }, 'amount'],
  ])('rejects invalid %s controls with the field in the error', (type, params, field) => {
    const manifest = withValue('document.layers.1.children.0.adjustment', { type, params });
    const error = expectCode(manifest, 'BAD_MANIFEST');
    expect(error.message).toContain(`document.layers[1].children[0].adjustment.params.${field}`);
  });

  it('rejects a newer version before looking at the rest', () => {
    const error = expectCode({ format: 'pvs', version: 7 }, 'UNSUPPORTED_VERSION');
    expect(error.message).toContain('version 7');
  });

  it.each([
    ['a non-object manifest', [1, 2]],
    ['a missing format marker', withValue('format', undefined)],
    ['another format', withValue('format', 'zip')],
    ['version 0', withValue('version', 0)],
    ['a fractional version', withValue('version', 1.5)],
    ['a string version', withValue('version', '1')],
    ['a missing app', withValue('app', undefined)],
    ['a missing document', withValue('document', undefined)],
    ['a missing buffer table', withValue('buffers', undefined)],
  ])('rejects %s', (_label, manifest) => {
    expectCode(manifest, 'BAD_MANIFEST');
  });

  it.each([
    ['document.width', 0],
    ['document.width', 16385],
    ['document.height', 2.5],
    ['document.ppi', 0],
    ['document.ppi', 'NaN'],
    ['document.name', 5],
    ['document.colorSpace', 'display-p3'],
    ['document.guidesLocked', 'yes'],
    ['document.activeLayerId', 5],
    ['document.selectedLayerIds', ['px', 3]],
    ['document.guides', [{ id: 'g', axis: 'z', position: 1 }]],
    ['document.guides', [{ id: 'g', axis: 'x', position: null }]],
    ['document.layers', {}],
    ['document.layers.0.kind', 'text'],
    ['document.layers.0.id', ''],
    ['document.layers.0.opacity', 1.01],
    ['document.layers.0.opacity', -0.01],
    ['document.layers.0.visible', 1],
    ['document.layers.0.blendMode', 'pass-through'],
    ['document.layers.0.blendMode', 'dissolve'],
    ['document.layers.0.width', 0],
    ['document.layers.0.height', 1.5],
    ['document.layers.0.offsetX', '0'],
    ['document.layers.0.mask', { buffer: 'm1' }],
    ['document.layers.0.mask', undefined],
    ['document.layers.1.children', null],
    ['document.layers.1.collapsed', undefined],
    ['document.layers.1.blendMode', 'linear-light'],
    ['document.layers.1.children.0.adjustment.type', 'vibrance'],
    ['document.layers.1.children.0.adjustment.params.master.hue', 181],
    ['document.layers.1.children.0.adjustment.params.ranges.blues', undefined],
    ['document.layers.1.children.1.adjustment.params.rgb', [{ x: 0, y: 0 }]],
    [
      'document.layers.1.children.1.adjustment.params.r',
      [
        { x: 10, y: 0 },
        { x: 10, y: 255 },
      ],
    ],
    [
      'document.layers.1.children.1.adjustment.params.g',
      [
        { x: 0, y: 0 },
        { x: 256, y: 255 },
      ],
    ],
    ['document.layers.1.children.2.adjustment.params.rgb.gamma', 10],
    ['document.layers.1.children.2.adjustment.params.b.outWhite', -1],
    ['document.layers.1.children.3.adjustment.params.exposure', 20.5],
    ['document.layers.1.children.3.adjustment.params.offset', -0.6],
    ['document.layers.1.children.3.adjustment.params.gamma', 0],
    ['buffers.b1.kind', 'rgb16'],
    ['buffers.b1.path', ''],
    ['buffers.m1.width', -4],
    ['buffers.m1', 'buffers/m1.png'],
  ])('rejects %s = %j', (path, value) => {
    const error = expectCode(withValue(path, value), 'BAD_MANIFEST');
    expect(error.message).toContain('Invalid manifest');
  });

  it('rejects curves with more than 16 points', () => {
    const points = Array.from({ length: 17 }, (_, index) => ({ x: index * 10, y: index * 10 }));
    expectCode(
      withValue('document.layers.1.children.1.adjustment.params.b', points),
      'BAD_MANIFEST',
    );
  });

  it('names the offending field in the message', () => {
    const error = expectCode(withValue('document.layers.0.opacity', 2), 'BAD_MANIFEST');
    expect(error.message).toContain('document.layers[0].opacity');
  });

  it('keeps "__proto__" buffer ids as plain keys', () => {
    const manifest = validManifest();
    const buffers = JSON.parse(
      '{"__proto__": {"path": "buffers/p.png", "kind": "rgba8", "width": 1, "height": 1}}',
    ) as Json;
    manifest.buffers = buffers;
    const parsed = parseManifest(manifest);
    expect(Object.hasOwn(parsed.buffers, '__proto__')).toBe(true);
    expect(parsed.buffers['__proto__']?.path).toBe('buffers/p.png');
  });

  it('does not overflow the stack on absurdly deep nesting', () => {
    let children: Json[] = [];
    const manifest = validManifest();
    (manifest.document as Json).layers = children;
    for (let depth = 0; depth < 5000; depth++) {
      const next: Json[] = [];
      children.push({
        id: `g${depth}`,
        name: 'g',
        kind: 'group',
        visible: true,
        locked: false,
        opacity: 1,
        mask: null,
        clipped: false,
        blendMode: 'normal',
        collapsed: false,
        children: next,
      });
      children = next;
    }
    expectCode(manifest, 'BAD_MANIFEST');
  });
});

describe('assertDocumentInvariants', () => {
  function documentFrom(manifest: Json): Document {
    return { ...parseManifest(manifest).document, selection: null };
  }

  it('accepts a valid document', () => {
    expect(() => assertDocumentInvariants(documentFrom(validManifest()))).not.toThrow();
  });

  it('reports invariant violations with a typed error', () => {
    const doc = documentFrom(withValue('document.layers.1.clipped', true));
    const error = errorOf(() => assertDocumentInvariants(doc));
    expect(error.code).toBe('INVARIANT_VIOLATION');
    expect(error.message).toContain('Groups cannot be clipped');
  });

  it('reports unknown active layers', () => {
    const doc = documentFrom(withValue('document.activeLayerId', 'ghost'));
    expect(errorOf(() => assertDocumentInvariants(doc)).code).toBe('INVARIANT_VIOLATION');
  });
});
