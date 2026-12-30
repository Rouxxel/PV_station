import { describe, expect, it } from 'vitest';
import { defaultLevelsParams } from '../adjustments/types';
import { createDocument, MAX_GROUP_DEPTH, validateInvariants } from './ops';
import {
  clipBaseOf,
  clippedAbove,
  collectBuffers,
  depthOf,
  findLayer,
  flatten,
  insertAt,
  moveLayer,
  parentOf,
  pathOf,
  removeLayer,
  TreeError,
  type TreeErrorCode,
} from './tree';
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

/**
 * A frozen document with three levels of nested groups and clipping:
 *
 *   root: bg, g1[ a, g2[ b, g3[ c, clipC(clipped) ], clipG3(clipped) ] ], base, clip1, clip2, top
 */
function fixture(overrides: Partial<Document> = {}): { doc: Document; snapshot: Document } {
  const doc = docWith(
    [
      pixel('bg'),
      group('g1', [
        pixel('a', { mask: { buffer: 'mask-a', enabled: true } }),
        group('g2', [
          pixel('b'),
          group('g3', [pixel('c'), adjustment('clipC', { clipped: true })], {
            mask: { buffer: 'mask-g3', enabled: false },
          }),
          pixel('clipG3', { clipped: true }),
        ]),
      ]),
      pixel('base'),
      adjustment('clip1', { clipped: true }),
      pixel('clip2', { clipped: true }),
      pixel('top'),
    ],
    {
      activeLayerId: 'top',
      selectedLayerIds: ['top'],
      selection: {
        width: 2,
        height: 1,
        alpha: new Uint8Array([255, 0]),
        bounds: { x: 0, y: 0, width: 1, height: 1 },
      },
      ...overrides,
    },
  );
  const snapshot = structuredClone(doc);
  return { doc: deepFreeze(doc), snapshot };
}

/** Child ids of a parent (`null` = root), bottom -> top, with clipped layers marked by `^`. */
function shape(doc: Document, parentId: string | null): string[] {
  const parent = parentId === null ? null : findLayer(doc.layers, parentId);
  const children = parent === null ? doc.layers : parent?.kind === 'group' ? parent.children : [];
  return children.map((layer) => (layer.clipped ? `^${layer.id}` : layer.id));
}

function expectValid(doc: Document): void {
  expect(validateInvariants(doc)).toEqual([]);
}

function expectTreeError(action: () => unknown, code: TreeErrorCode): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TreeError);
  expect((caught as TreeError).code).toBe(code);
}

/** A chain of `levels` nested groups ending in a pixel leaf; ids are `${prefix}1..n`. */
function chain(prefix: string, levels: number): GroupLayer {
  let layer: Layer = pixel(`${prefix}-leaf`);
  for (let level = levels; level >= 1; level--) layer = group(`${prefix}${level}`, [layer]);
  return layer as GroupLayer;
}

describe('lookups', () => {
  const { doc } = fixture();

  it('finds layers at every nesting level', () => {
    expect(findLayer(doc.layers, 'c')?.id).toBe('c');
    expect(findLayer(doc.layers, 'missing')).toBeUndefined();
  });

  it('returns index paths', () => {
    expect(pathOf(doc.layers, 'bg')).toEqual([0]);
    expect(pathOf(doc.layers, 'g2')).toEqual([1, 1]);
    expect(pathOf(doc.layers, 'clipC')).toEqual([1, 1, 1, 1]);
    expect(pathOf(doc.layers, 'missing')).toBeUndefined();
  });

  it('returns the parent group, null at the root and undefined when missing', () => {
    expect(parentOf(doc.layers, 'c')?.id).toBe('g3');
    expect(parentOf(doc.layers, 'g2')?.id).toBe('g1');
    expect(parentOf(doc.layers, 'top')).toBeNull();
    expect(parentOf(doc.layers, 'missing')).toBeUndefined();
  });

  it('returns the depth as the number of containing groups', () => {
    expect(depthOf(doc.layers, 'bg')).toBe(0);
    expect(depthOf(doc.layers, 'g1')).toBe(0);
    expect(depthOf(doc.layers, 'a')).toBe(1);
    expect(depthOf(doc.layers, 'g3')).toBe(2);
    expect(depthOf(doc.layers, 'c')).toBe(3);
    expect(depthOf(doc.layers, 'missing')).toBeUndefined();
  });

  it('flattens depth-first, bottom to top, children before their group', () => {
    expect(flatten(doc.layers).map((layer) => layer.id)).toEqual([
      'bg',
      'a',
      'b',
      'c',
      'clipC',
      'g3',
      'clipG3',
      'g2',
      'g1',
      'base',
      'clip1',
      'clip2',
      'top',
    ]);
  });

  it('resolves clip bases, including a group as base', () => {
    expect(clipBaseOf(doc.layers, 'clip2')?.id).toBe('base');
    expect(clipBaseOf(doc.layers, 'clip1')?.id).toBe('base');
    expect(clipBaseOf(doc.layers, 'clipG3')?.id).toBe('g3');
    expect(clipBaseOf(doc.layers, 'clipC')?.id).toBe('c');
    expect(clipBaseOf(doc.layers, 'base')).toBeUndefined();
    expect(clipBaseOf(doc.layers, 'missing')).toBeUndefined();
  });

  it('lists the layers clipped to a base', () => {
    expect(clippedAbove(doc.layers, 'base').map((layer) => layer.id)).toEqual(['clip1', 'clip2']);
    expect(clippedAbove(doc.layers, 'g3').map((layer) => layer.id)).toEqual(['clipG3']);
    expect(clippedAbove(doc.layers, 'top')).toEqual([]);
    expect(clippedAbove(doc.layers, 'clip1')).toEqual([]);
    expect(clippedAbove(doc.layers, 'missing')).toEqual([]);
  });

  it('collects original photo buffers from nested layers once', () => {
    const framing = {
      source: { buffer: 'photo-source', width: 4, height: 3 },
      crop: { x: 0, y: 0, width: 2, height: 2 },
      panX: 0,
      panY: 0,
      zoom: 1,
    };
    const layers = [
      pixel('bottom', { framing }),
      { ...(doc.layers[1] as GroupLayer), children: [pixel('nested', { framing })] },
    ];
    expect(collectBuffers(layers)).toEqual(['buf-bottom', 'photo-source', 'buf-nested']);
  });

  it('collects every pixel and mask buffer once', () => {
    const layers = [...doc.layers, pixel('dup', { buffer: 'buf-bg' })];
    expect(collectBuffers(layers)).toEqual([
      'buf-bg',
      'buf-a',
      'mask-a',
      'buf-b',
      'mask-g3',
      'buf-c',
      'buf-clipG3',
      'buf-base',
      'buf-clip2',
      'buf-top',
    ]);
  });
});

describe('insertAt', () => {
  it('inserts at the root and inside a nested group, sharing untouched subtrees', () => {
    const { doc, snapshot } = fixture();
    const atRoot = insertAt(doc, pixel('new'), null, 0);
    expect(shape(atRoot, null)[0]).toBe('new');
    expect(atRoot.layers[2]).toBe(doc.layers[1]);

    const nested = insertAt(doc, pixel('new'), 'g3', 1);
    expect(shape(nested, 'g3')).toEqual(['c', 'new', '^clipC']);
    expect(nested.layers[0]).toBe(doc.layers[0]);
    expect(clipBaseOf(nested.layers, 'clipC')?.id).toBe('new');
    expectValid(atRoot);
    expectValid(nested);
    expect(doc).toEqual(snapshot);
  });

  it('unclips a clipped layer inserted at the bottom and keeps it clipped above a base', () => {
    const { doc } = fixture();
    const bottom = insertAt(doc, pixel('new', { clipped: true }), 'g2', 0);
    expect(shape(bottom, 'g2')).toEqual(['new', 'b', 'g3', '^clipG3']);
    const above = insertAt(doc, pixel('new', { clipped: true }), null, 5);
    expect(shape(above, null)).toEqual(['bg', 'g1', 'base', '^clip1', '^clip2', '^new', 'top']);
    expectValid(bottom);
    expectValid(above);
  });

  it('inserts a whole group subtree', () => {
    const { doc } = fixture();
    const next = insertAt(doc, group('gx', [pixel('x1'), pixel('x2')]), 'g1', 2);
    expect(shape(next, 'gx')).toEqual(['x1', 'x2']);
    expect(depthOf(next.layers, 'x2')).toBe(2);
    expectValid(next);
  });

  it('rejects unknown or non-group parents, bad indices and duplicate ids', () => {
    const { doc } = fixture();
    expectTreeError(() => insertAt(doc, pixel('new'), 'missing', 0), 'LAYER_NOT_FOUND');
    expectTreeError(() => insertAt(doc, pixel('new'), 'bg', 0), 'NOT_A_GROUP');
    expectTreeError(() => insertAt(doc, pixel('new'), 'g3', 3), 'INDEX_OUT_OF_RANGE');
    expectTreeError(() => insertAt(doc, pixel('new'), null, -1), 'INDEX_OUT_OF_RANGE');
    expectTreeError(() => insertAt(doc, pixel('c'), null, 0), 'DUPLICATE_ID');
    expectTreeError(() => insertAt(doc, group('gx', [pixel('top')]), null, 0), 'DUPLICATE_ID');
  });

  it('rejects groups that would nest deeper than the limit', () => {
    const { doc } = fixture();
    // g3 is nesting level 3, so a chain of MAX - 3 groups fits and one more does not.
    const fits = insertAt(doc, chain('n', MAX_GROUP_DEPTH - 3), 'g3', 0);
    expectValid(fits);
    expectTreeError(
      () => insertAt(doc, chain('n', MAX_GROUP_DEPTH - 2), 'g3', 0),
      'DEPTH_EXCEEDED',
    );
  });
});

describe('removeLayer', () => {
  it('removes a nested layer and shares untouched subtrees', () => {
    const { doc, snapshot } = fixture();
    const next = removeLayer(doc, 'b');
    expect(shape(next, 'g2')).toEqual(['g3', '^clipG3']);
    expect(next.layers[2]).toBe(doc.layers[2]);
    expectValid(next);
    expect(doc).toEqual(snapshot);
  });

  it('removes a group with its whole subtree', () => {
    const { doc } = fixture({ selectedLayerIds: ['c', 'top'], activeLayerId: 'top' });
    const next = removeLayer(doc, 'g2');
    expect(shape(next, 'g1')).toEqual(['a']);
    expect(findLayer(next.layers, 'c')).toBeUndefined();
    expect(next.selectedLayerIds).toEqual(['top']);
    expect(next.activeLayerId).toBe('top');
    expectValid(next);
  });

  it('unclips the layers clipped to a removed base', () => {
    const { doc } = fixture();
    const next = removeLayer(doc, 'base');
    expect(shape(next, null)).toEqual(['bg', 'g1', 'clip1', 'clip2', 'top']);
    const nested = removeLayer(doc, 'g3');
    expect(shape(nested, 'g2')).toEqual(['b', 'clipG3']);
    expectValid(next);
    expectValid(nested);
  });

  it('removing a clipped layer leaves the rest of the clipping group intact', () => {
    const { doc } = fixture();
    const next = removeLayer(doc, 'clip1');
    expect(shape(next, null)).toEqual(['bg', 'g1', 'base', '^clip2', 'top']);
    expectValid(next);
  });

  it('activates the last remaining selected layer when the active layer is removed', () => {
    const { doc } = fixture({ activeLayerId: 'top', selectedLayerIds: ['bg', 'base', 'top'] });
    const next = removeLayer(doc, 'top');
    expect(next.activeLayerId).toBe('base');
    expect(next.selectedLayerIds).toEqual(['bg', 'base']);
    expectValid(next);
  });

  it('falls back to the neighbour below, then above, then the parent', () => {
    const below = removeLayer(fixture({ activeLayerId: 'b', selectedLayerIds: ['b'] }).doc, 'g3');
    expect(below.activeLayerId).toBe('b');
    expect(below.selectedLayerIds).toEqual(['b']);

    const above = removeLayer(fixture({ activeLayerId: 'b', selectedLayerIds: ['b'] }).doc, 'b');
    expect(above.activeLayerId).toBe('g3');
    expect(above.selectedLayerIds).toEqual(['g3']);

    const single = docWith([group('g', [pixel('only')])], {
      activeLayerId: 'only',
      selectedLayerIds: ['only'],
    });
    const parent = removeLayer(deepFreeze(single), 'only');
    expect(parent.activeLayerId).toBe('g');
    expect(parent.selectedLayerIds).toEqual(['g']);

    const last = removeLayer(deepFreeze(docWith([pixel('x')], { activeLayerId: 'x' })), 'x');
    expect(last.activeLayerId).toBeNull();
    expect(last.selectedLayerIds).toEqual([]);
    for (const doc of [below, above, parent, last]) expectValid(doc);
  });

  it('activates a neighbour when the removed group contained the active layer', () => {
    const { doc } = fixture({ activeLayerId: 'c', selectedLayerIds: ['c'] });
    const next = removeLayer(doc, 'g1');
    expect(next.activeLayerId).toBe('bg');
    expect(next.selectedLayerIds).toEqual(['bg']);
    expectValid(next);
  });

  it('keeps the selection array when nothing selected was removed', () => {
    const { doc } = fixture();
    expect(removeLayer(doc, 'bg').selectedLayerIds).toBe(doc.selectedLayerIds);
  });

  it('throws for an unknown layer', () => {
    expectTreeError(() => removeLayer(fixture().doc, 'missing'), 'LAYER_NOT_FOUND');
  });
});

describe('moveLayer', () => {
  it('reorders within the same parent using the final index', () => {
    const { doc, snapshot } = fixture();
    const up = moveLayer(doc, 'bg', null, 2);
    expect(shape(up, null)).toEqual(['g1', 'base', 'bg', '^clip1', '^clip2', 'top']);
    // bg became the new base of the clipped layers above it.
    expect(clipBaseOf(up.layers, 'clip1')?.id).toBe('bg');
    const down = moveLayer(doc, 'top', null, 0);
    expect(shape(down, null)).toEqual(['top', 'bg', 'g1', 'base', '^clip1', '^clip2']);
    expectValid(up);
    expectValid(down);
    expect(doc).toEqual(snapshot);
  });

  it('returns the document unchanged when the layer does not move', () => {
    const { doc } = fixture();
    expect(moveLayer(doc, 'base', null, 2)).toBe(doc);
  });

  it('moves a layer into a group three levels deep and back out to the root', () => {
    const { doc } = fixture();
    const into = moveLayer(doc, 'top', 'g3', 1);
    expect(shape(into, 'g3')).toEqual(['c', 'top', '^clipC']);
    expect(shape(into, null)).toEqual(['bg', 'g1', 'base', '^clip1', '^clip2']);
    expect(depthOf(into.layers, 'top')).toBe(3);
    expect(into.activeLayerId).toBe('top');
    expectValid(into);

    const outOf = moveLayer(into, 'top', null, 0);
    expect(shape(outOf, null)).toEqual(['top', 'bg', 'g1', 'base', '^clip1', '^clip2']);
    // top was clipC's base, so moving it away releases clipC.
    expect(shape(outOf, 'g3')).toEqual(['c', 'clipC']);
    expectValid(outOf);
  });

  it('moves a group with its subtree between parents', () => {
    const { doc } = fixture();
    const next = moveLayer(doc, 'g3', null, 0);
    expect(shape(next, null)[0]).toBe('g3');
    expect(shape(next, 'g3')).toEqual(['c', '^clipC']);
    expect(depthOf(next.layers, 'clipC')).toBe(1);
    // clipG3 lost its base and is released.
    expect(shape(next, 'g2')).toEqual(['b', 'clipG3']);
    expectValid(next);
  });

  it('releases the clipped layers when their base moves away (same parent)', () => {
    const { doc } = fixture();
    const next = moveLayer(doc, 'base', null, 5);
    expect(shape(next, null)).toEqual(['bg', 'g1', 'clip1', 'clip2', 'top', 'base']);
    expectValid(next);
  });

  it('releases the clipped layers when their base moves into a group', () => {
    const { doc } = fixture();
    const next = moveLayer(doc, 'base', 'g1', 0);
    expect(shape(next, null)).toEqual(['bg', 'g1', 'clip1', 'clip2', 'top']);
    expect(shape(next, 'g1')).toEqual(['base', 'a', 'g2']);
    expectValid(next);
  });

  it('unclips a clipped layer that becomes the bottom child or lands without a base', () => {
    const { doc } = fixture();
    const bottom = moveLayer(doc, 'clip2', null, 0);
    expect(shape(bottom, null)).toEqual(['clip2', 'bg', 'g1', 'base', '^clip1', 'top']);
    const intoGroup = moveLayer(doc, 'clip1', 'g2', 0);
    expect(shape(intoGroup, 'g2')).toEqual(['clip1', 'b', 'g3', '^clipG3']);
    expect(shape(intoGroup, null)).toEqual(['bg', 'g1', 'base', '^clip2', 'top']);
    expectValid(bottom);
    expectValid(intoGroup);
  });

  it('keeps a clipped layer clipped when it lands above another base', () => {
    const { doc } = fixture();
    const next = moveLayer(doc, 'clipC', 'g2', 3);
    expect(shape(next, 'g2')).toEqual(['b', 'g3', '^clipG3', '^clipC']);
    expect(shape(next, 'g3')).toEqual(['c']);
    expect(clipBaseOf(next.layers, 'clipC')?.id).toBe('g3');
    expectValid(next);
  });

  it('throws when moving a group into itself or a descendant', () => {
    const { doc } = fixture();
    expectTreeError(() => moveLayer(doc, 'g1', 'g1', 0), 'MOVE_INTO_SELF');
    expectTreeError(() => moveLayer(doc, 'g1', 'g3', 0), 'MOVE_INTO_SELF');
  });

  it('throws when a move would nest groups deeper than the limit', () => {
    const deep = chain('d', MAX_GROUP_DEPTH - 1); // innermost group d9 is at level 9
    const doc = deepFreeze(docWith([deep, group('free', [group('inner', [])])]));
    expectTreeError(() => moveLayer(doc, 'free', 'd9', 0), 'DEPTH_EXCEEDED');
    const fits = moveLayer(doc, 'inner', 'd9', 0);
    expect(depthOf(fits.layers, 'inner')).toBe(MAX_GROUP_DEPTH - 1);
    expectValid(fits);
  });

  it('rejects unknown layers, non-group targets and out-of-range indices', () => {
    const { doc } = fixture();
    expectTreeError(() => moveLayer(doc, 'missing', null, 0), 'LAYER_NOT_FOUND');
    expectTreeError(() => moveLayer(doc, 'top', 'missing', 0), 'LAYER_NOT_FOUND');
    expectTreeError(() => moveLayer(doc, 'top', 'bg', 0), 'NOT_A_GROUP');
    // Same parent: the final index can be at most length - 1.
    expectTreeError(() => moveLayer(doc, 'top', null, 6), 'INDEX_OUT_OF_RANGE');
    expectTreeError(() => moveLayer(doc, 'top', 'g3', 3), 'INDEX_OUT_OF_RANGE');
    expectTreeError(() => moveLayer(doc, 'top', null, 1.5), 'INDEX_OUT_OF_RANGE');
  });
});
