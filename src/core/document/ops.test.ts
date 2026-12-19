import { describe, expect, it } from 'vitest';
import {
  defaultCurvesParams,
  defaultExposureParams,
  defaultHslParams,
  defaultLevelsParams,
} from '../adjustments/types';
import {
  addGuide,
  createDocument,
  createId,
  findLayer,
  MAX_GROUP_DEPTH,
  moveGuide,
  removeGuide,
  setActiveLayer,
  setSelectedLayers,
  updateLayer,
  validateInvariants,
  type InvariantErrorCode,
  type LayerPatch,
} from './ops';
import type { AdjustmentLayer, Document, GroupLayer, Layer, PixelLayer } from './types';

/** Recursively freezes plain objects and arrays (typed arrays cannot be frozen). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function pixel(id: string, overrides: Partial<PixelLayer> = {}): PixelLayer {
  return {
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    kind: 'pixel',
    blendMode: 'normal',
    buffer: `buf-${id}`,
    width: 100,
    height: 80,
    offsetX: 0,
    offsetY: 0,
    ...overrides,
  };
}

function adjustment(id: string, overrides: Partial<AdjustmentLayer> = {}): AdjustmentLayer {
  return {
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    kind: 'adjustment',
    blendMode: 'normal',
    adjustment: { type: 'levels', params: defaultLevelsParams() },
    ...overrides,
  };
}

function group(id: string, children: Layer[], overrides: Partial<GroupLayer> = {}): GroupLayer {
  return {
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    mask: null,
    clipped: false,
    kind: 'group',
    blendMode: 'pass-through',
    children,
    collapsed: false,
    ...overrides,
  };
}

function docWith(layers: Layer[], overrides: Partial<Document> = {}): Document {
  return {
    ...createDocument({ id: 'doc-1', name: 'Untitled', width: 100, height: 80 }),
    layers,
    ...overrides,
  };
}

/** A frozen document with a nested group, plus a deep copy to prove it was never mutated. */
function frozenFixture(): { doc: Document; snapshot: Document } {
  const doc = docWith(
    [
      pixel('bg'),
      group('g1', [pixel('inner'), adjustment('adj', { clipped: true })]),
      pixel('top'),
    ],
    {
      activeLayerId: 'top',
      selectedLayerIds: ['top'],
      guides: [
        { id: 'gx', axis: 'x', position: 10 },
        { id: 'gy', axis: 'y', position: 20.5 },
      ],
      selection: {
        width: 2,
        height: 1,
        alpha: new Uint8Array([255, 0]),
        bounds: { x: 0, y: 0, width: 1, height: 1 },
      },
    },
  );
  const snapshot = structuredClone(doc);
  return { doc: deepFreeze(doc), snapshot };
}

function nestedGroups(levels: number): Layer[] {
  let layers: Layer[] = [pixel('leaf')];
  for (let level = levels; level >= 1; level--) {
    layers = [group(`g${level}`, layers)];
  }
  return layers;
}

function codesFor(doc: Document): Array<[InvariantErrorCode, string | null]> {
  return validateInvariants(doc).map((error) => [error.code, error.layerId]);
}

describe('createId', () => {
  it('returns 21 URL-safe characters and does not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => createId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(/^[0-9A-Za-z_-]{21}$/);
  });
});

describe('createDocument', () => {
  it('creates an empty, valid document with defaults', () => {
    const doc = createDocument({ name: 'Poster', width: 1920, height: 1080 });
    expect(doc).toMatchObject({
      name: 'Poster',
      width: 1920,
      height: 1080,
      ppi: 72,
      layers: [],
      activeLayerId: null,
      selectedLayerIds: [],
      selection: null,
      guides: [],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    });
    expect(doc.id).toMatch(/^[0-9A-Za-z_-]{21}$/);
    expect(validateInvariants(doc)).toEqual([]);
  });

  it('accepts an explicit id and ppi', () => {
    const doc = createDocument({ id: 'abc', name: 'A', width: 1, height: 16384, ppi: 300 });
    expect(doc.id).toBe('abc');
    expect(doc.ppi).toBe(300);
  });

  it.each([
    [0, 10],
    [10, 16385],
    [10.5, 10],
    [Number.NaN, 10],
  ])('rejects size %s x %s', (width, height) => {
    expect(() => createDocument({ name: 'A', width, height })).toThrow(RangeError);
  });

  it('rejects a non-positive ppi', () => {
    expect(() => createDocument({ name: 'A', width: 10, height: 10, ppi: 0 })).toThrow(RangeError);
  });

  it('does not mutate its options', () => {
    const options = deepFreeze({ name: 'A', width: 10, height: 10 });
    expect(() => createDocument(options)).not.toThrow();
  });
});

describe('updateLayer', () => {
  it('updates a root layer and shares untouched layers', () => {
    const { doc, snapshot } = frozenFixture();
    const next = updateLayer(doc, 'top', { opacity: 0.5, name: 'Top' });
    expect(findLayer(next.layers, 'top')).toMatchObject({ opacity: 0.5, name: 'Top' });
    expect(next.layers[0]).toBe(doc.layers[0]);
    expect(next.layers[1]).toBe(doc.layers[1]);
    expect(doc).toEqual(snapshot);
  });

  it('updates a layer nested inside a group', () => {
    const { doc, snapshot } = frozenFixture();
    const next = updateLayer(doc, 'adj', {
      adjustment: { type: 'exposure', params: defaultExposureParams() },
    });
    const adj = findLayer(next.layers, 'adj') as AdjustmentLayer;
    expect(adj.adjustment.type).toBe('exposure');
    expect(next.layers[1]).not.toBe(doc.layers[1]);
    expect((next.layers[1] as GroupLayer).children[0]).toBe(
      (doc.layers[1] as GroupLayer).children[0],
    );
    expect(next.layers[2]).toBe(doc.layers[2]);
    expect(doc).toEqual(snapshot);
  });

  it('can set a group blend mode', () => {
    const { doc } = frozenFixture();
    const next = updateLayer(doc, 'g1', { blendMode: 'normal', collapsed: true });
    expect(findLayer(next.layers, 'g1')).toMatchObject({ blendMode: 'normal', collapsed: true });
  });

  it('throws for an unknown layer', () => {
    const { doc } = frozenFixture();
    expect(() => updateLayer(doc, 'missing', { visible: false })).toThrow(/not found/);
  });

  it.each(['id', 'kind', 'children'])('refuses to change %s', (key) => {
    const { doc } = frozenFixture();
    const patch = { [key]: 'x' } as unknown as LayerPatch;
    expect(() => updateLayer(doc, 'top', patch)).toThrow(key);
  });
});

describe('setActiveLayer', () => {
  it('activates a nested layer and makes it the only selected layer', () => {
    const { doc, snapshot } = frozenFixture();
    const next = setActiveLayer(doc, 'inner');
    expect(next.activeLayerId).toBe('inner');
    expect(next.selectedLayerIds).toEqual(['inner']);
    expect(next.layers).toBe(doc.layers);
    expect(doc).toEqual(snapshot);
  });

  it('clears the active and selected layers with null', () => {
    const { doc } = frozenFixture();
    const next = setActiveLayer(doc, null);
    expect(next.activeLayerId).toBeNull();
    expect(next.selectedLayerIds).toEqual([]);
  });

  it('throws for an unknown layer', () => {
    const { doc } = frozenFixture();
    expect(() => setActiveLayer(doc, 'missing')).toThrow(/not found/);
  });
});

describe('setSelectedLayers', () => {
  it('keeps the current active layer when it stays selected and removes duplicates', () => {
    const { doc, snapshot } = frozenFixture();
    const next = setSelectedLayers(doc, ['bg', 'top', 'bg']);
    expect(next.selectedLayerIds).toEqual(['bg', 'top']);
    expect(next.activeLayerId).toBe('top');
    expect(doc).toEqual(snapshot);
  });

  it('falls back to the last id when the active layer is deselected', () => {
    const { doc } = frozenFixture();
    const next = setSelectedLayers(doc, ['inner', 'bg']);
    expect(next.activeLayerId).toBe('bg');
  });

  it('uses an explicit active id', () => {
    const { doc } = frozenFixture();
    const next = setSelectedLayers(doc, ['inner', 'bg', 'top'], 'inner');
    expect(next.activeLayerId).toBe('inner');
    expect(next.selectedLayerIds).toContain(next.activeLayerId);
  });

  it('clears the active layer for an empty selection', () => {
    const { doc } = frozenFixture();
    const next = setSelectedLayers(doc, []);
    expect(next.activeLayerId).toBeNull();
    expect(next.selectedLayerIds).toEqual([]);
  });

  it('throws for unknown ids or an active id outside the selection', () => {
    const { doc } = frozenFixture();
    expect(() => setSelectedLayers(doc, ['bg', 'missing'])).toThrow(/not found/);
    expect(() => setSelectedLayers(doc, ['bg'], 'top')).toThrow(/selected/);
  });
});

describe('guides', () => {
  it('adds a guide with a generated id', () => {
    const { doc, snapshot } = frozenFixture();
    const next = addGuide(doc, 'y', 33.25);
    expect(next.guides).toHaveLength(3);
    expect(next.guides[2]).toMatchObject({ axis: 'y', position: 33.25 });
    expect(next.guides[2]!.id).toMatch(/^[0-9A-Za-z_-]{21}$/);
    expect(doc).toEqual(snapshot);
  });

  it('adds a guide with an explicit id and rejects duplicates', () => {
    const { doc } = frozenFixture();
    expect(addGuide(doc, 'x', 5, 'g-new').guides[2]).toEqual({
      id: 'g-new',
      axis: 'x',
      position: 5,
    });
    expect(() => addGuide(doc, 'x', 5, 'gx')).toThrow(/already exists/);
  });

  it('moves a guide', () => {
    const { doc, snapshot } = frozenFixture();
    const next = moveGuide(doc, 'gy', -4);
    expect(next.guides[1]).toEqual({ id: 'gy', axis: 'y', position: -4 });
    expect(next.guides[0]).toBe(doc.guides[0]);
    expect(doc).toEqual(snapshot);
  });

  it('removes a guide', () => {
    const { doc, snapshot } = frozenFixture();
    const next = removeGuide(doc, 'gx');
    expect(next.guides.map((guide) => guide.id)).toEqual(['gy']);
    expect(doc).toEqual(snapshot);
  });

  it('rejects unknown guides and non-finite positions', () => {
    const { doc } = frozenFixture();
    expect(() => moveGuide(doc, 'missing', 1)).toThrow(/not found/);
    expect(() => removeGuide(doc, 'missing')).toThrow(/not found/);
    expect(() => addGuide(doc, 'x', Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => moveGuide(doc, 'gx', Number.NaN)).toThrow(RangeError);
  });
});

describe('validateInvariants', () => {
  it('accepts a valid tree with clipping, groups as bases and nested groups at the limit', () => {
    const { doc, snapshot } = frozenFixture();
    expect(validateInvariants(doc)).toEqual([]);
    expect(doc).toEqual(snapshot);

    const groupBase = docWith([group('base', [pixel('a')]), pixel('clip', { clipped: true })]);
    expect(validateInvariants(groupBase)).toEqual([]);
    expect(validateInvariants(docWith(nestedGroups(MAX_GROUP_DEPTH)))).toEqual([]);
  });

  it('accepts consecutive clipped layers sharing one base', () => {
    const doc = docWith([
      pixel('base'),
      pixel('c1', { clipped: true }),
      adjustment('c2', { clipped: true }),
    ]);
    expect(validateInvariants(doc)).toEqual([]);
  });

  it('reports CLIP_WITHOUT_BASE', () => {
    const doc = deepFreeze(docWith([pixel('a', { clipped: true }), pixel('b', { clipped: true })]));
    expect(codesFor(doc)).toContainEqual(['CLIP_WITHOUT_BASE', 'b']);
  });

  it('reports BOTTOM_CLIPPED, also inside groups', () => {
    const doc = deepFreeze(docWith([group('g', [pixel('a', { clipped: true }), pixel('b')])]));
    expect(codesFor(doc)).toEqual([['BOTTOM_CLIPPED', 'a']]);
  });

  it('reports GROUP_CLIPPED', () => {
    const doc = deepFreeze(docWith([pixel('base'), group('g', [], { clipped: true })]));
    expect(codesFor(doc)).toEqual([['GROUP_CLIPPED', 'g']]);
  });

  it('reports PASS_THROUGH_ON_NON_GROUP', () => {
    const layer = { ...pixel('a'), blendMode: 'pass-through' } as unknown as PixelLayer;
    const doc = deepFreeze(docWith([layer]));
    expect(codesFor(doc)).toEqual([['PASS_THROUGH_ON_NON_GROUP', 'a']]);
  });

  it('reports DEPTH_EXCEEDED for a group nested deeper than the limit', () => {
    const doc = deepFreeze(docWith(nestedGroups(MAX_GROUP_DEPTH + 1)));
    expect(codesFor(doc)).toEqual([['DEPTH_EXCEEDED', `g${MAX_GROUP_DEPTH + 1}`]]);
  });

  it('reports DUPLICATE_ID', () => {
    const doc = deepFreeze(docWith([pixel('a'), group('g', [pixel('a')])]));
    expect(codesFor(doc)).toEqual([['DUPLICATE_ID', 'a']]);
  });

  it.each([-0.1, 1.1, Number.NaN])('reports BAD_OPACITY for %s', (opacity) => {
    const doc = deepFreeze(docWith([pixel('a', { opacity })]));
    expect(codesFor(doc)).toEqual([['BAD_OPACITY', 'a']]);
  });

  it.each([
    [0, 10],
    [10, -1],
    [2.5, 10],
  ])('reports BAD_LAYER_SIZE for %s x %s', (width, height) => {
    const doc = deepFreeze(docWith([pixel('a', { width, height })]));
    expect(codesFor(doc)).toEqual([['BAD_LAYER_SIZE', 'a']]);
  });

  it('reports BAD_DOCUMENT_SIZE', () => {
    const doc = deepFreeze(docWith([], { width: 0 }));
    expect(codesFor(doc)).toEqual([['BAD_DOCUMENT_SIZE', null]]);
  });

  it('reports UNKNOWN_ACTIVE_LAYER and UNKNOWN_SELECTED_LAYER', () => {
    const doc = deepFreeze(
      docWith([pixel('a')], { activeLayerId: 'ghost', selectedLayerIds: ['a', 'ghost'] }),
    );
    expect(codesFor(doc)).toEqual([
      ['UNKNOWN_ACTIVE_LAYER', 'ghost'],
      ['UNKNOWN_SELECTED_LAYER', 'ghost'],
    ]);
  });

  it('returns errors with a human-readable message', () => {
    const [error] = validateInvariants(docWith([pixel('a', { clipped: true })]));
    expect(error).toMatchObject({ code: 'BOTTOM_CLIPPED', layerId: 'a' });
    expect(error!.message.length).toBeGreaterThan(0);
  });
});

describe('adjustment defaults', () => {
  it('are identity parameters', () => {
    const hsl = defaultHslParams();
    for (const range of [hsl.master, ...Object.values(hsl.ranges)]) {
      expect(range).toEqual({ hue: 0, saturation: 0, lightness: 0 });
    }
    expect(Object.keys(hsl.ranges)).toEqual([
      'reds',
      'yellows',
      'greens',
      'cyans',
      'blues',
      'magentas',
    ]);
    const curves = defaultCurvesParams();
    for (const channel of [curves.rgb, curves.r, curves.g, curves.b]) {
      expect(channel).toEqual([
        { x: 0, y: 0 },
        { x: 255, y: 255 },
      ]);
    }
    const levels = defaultLevelsParams();
    for (const channel of [levels.rgb, levels.r, levels.g, levels.b]) {
      expect(channel).toEqual({ inBlack: 0, inWhite: 255, gamma: 1, outBlack: 0, outWhite: 255 });
    }
    expect(defaultExposureParams()).toEqual({ exposure: 0, offset: 0, gamma: 1 });
  });

  it('return fresh objects on every call', () => {
    expect(defaultHslParams()).not.toBe(defaultHslParams());
    expect(defaultCurvesParams().rgb).not.toBe(defaultCurvesParams().rgb);
  });
});
