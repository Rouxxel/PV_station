// Deterministic layer-tree fixtures for the group and clipping compositing tests.
// Expected bytes are kept in the test beside the hand calculation that produced them.

import type {
  AdjustmentLayer,
  BufferId,
  Document,
  GroupLayer,
  Layer,
} from '../../../../core/document/types';
import {
  adjustmentLayer,
  buffersOf,
  documentOf,
  groupLayer,
  maskValues,
  pixelLayer,
  rgbaPixels,
  solidRgba,
  type Rgba8,
} from '../builders';

export interface GroupCompositingFixture {
  doc: Document;
  buffers: Map<BufferId, Uint8ClampedArray | Uint8Array>;
}

const RED: Rgba8 = [255, 0, 0, 255];
const GREEN: Rgba8 = [0, 255, 0, 255];
const BLUE: Rgba8 = [0, 0, 255, 255];
const BLACK: Rgba8 = [0, 0, 0, 255];
const GREY: Rgba8 = [64, 32, 16, 255];
const SEMI_BLUE: Rgba8 = [0, 0, 255, 128];

function plusOneStopAdjustment(
  id: string,
  overrides: Partial<Omit<AdjustmentLayer, 'kind' | 'id' | 'adjustment'>> = {},
): AdjustmentLayer {
  return {
    ...adjustmentLayer(id),
    adjustment: { type: 'exposure', params: { exposure: 1, offset: 0, gamma: 1 } },
    ...overrides,
  };
}

function normalGroup(id: string, children: Layer[]): GroupLayer {
  return { ...groupLayer(id, children), blendMode: 'normal' };
}

function passThroughLayers(): { outside: Layer; multiplyRed: Layer; green: Layer } {
  return {
    outside: pixelLayer('outside'),
    multiplyRed: pixelLayer('multiply-red', { blendMode: 'multiply' }),
    green: pixelLayer('green', { opacity: 0.5 }),
  };
}

function passThroughBuffers() {
  return buffersOf({
    'outside-pixels': rgbaPixels([BLUE]),
    'multiply-red-pixels': rgbaPixels([RED]),
    'green-pixels': rgbaPixels([GREEN]),
  });
}

/** Blue below a Pass Through group containing opaque Multiply red, then half-opacity Normal green. */
export function passThroughGroupedFixture(): GroupCompositingFixture {
  const { outside, multiplyRed, green } = passThroughLayers();
  return {
    doc: documentOf(1, 1, [outside, groupLayer('pass', [multiplyRed, green])]),
    buffers: passThroughBuffers(),
  };
}

/** The same stack as `passThroughGroupedFixture`, ungrouped. */
export function passThroughUngroupedFixture(): GroupCompositingFixture {
  const { outside, multiplyRed, green } = passThroughLayers();
  return {
    doc: documentOf(1, 1, [outside, multiplyRed, green]),
    buffers: passThroughBuffers(),
  };
}

/** A Normal (isolated) group whose exposure adjustment sits above a one-pixel-wide child. */
export function isolatedAdjustmentFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(2, 1, [
      pixelLayer('outside', { width: 2 }),
      normalGroup('isolated', [pixelLayer('inner'), plusOneStopAdjustment('inner-adjust')]),
    ]),
    buffers: buffersOf({
      'outside-pixels': solidRgba(2, 1, GREY),
      'inner-pixels': rgbaPixels([GREY]),
    }),
  };
}

/** A Pass Through group containing only an exposure adjustment above document content. */
export function passThroughAdjustmentFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(2, 1, [
      pixelLayer('outside', { width: 2 }),
      groupLayer('pass', [plusOneStopAdjustment('pass-adjust')]),
    ]),
    buffers: buffersOf({ 'outside-pixels': solidRgba(2, 1, GREY) }),
  };
}

/** A one-pixel-wide base with a clipped exposure adjustment over wider document content. */
export function clippedAdjustmentFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(2, 1, [
      pixelLayer('outside', { width: 2 }),
      pixelLayer('base'),
      plusOneStopAdjustment('clipped-adjust', { clipped: true }),
    ]),
    buffers: buffersOf({
      'outside-pixels': solidRgba(2, 1, GREY),
      'base-pixels': rgbaPixels([GREY]),
    }),
  };
}

/** Base blue, half-red clipped below a clipped exposure adjustment. */
export function clippedStackAdjustmentFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(1, 1, [
      pixelLayer('base'),
      pixelLayer('red', { clipped: true, opacity: 0.5 }),
      plusOneStopAdjustment('clipped-adjust', { clipped: true }),
    ]),
    buffers: buffersOf({
      'base-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}

/** Three nested groups: Pass Through outer, Multiply middle, Screen inner. */
export function nestedGroupsFixture(): GroupCompositingFixture {
  const innermost: GroupLayer = {
    ...groupLayer('g3', [pixelLayer('green', { opacity: 0.5 })]),
    blendMode: 'screen',
  };
  const middle: GroupLayer = {
    ...groupLayer('g2', [pixelLayer('red'), innermost]),
    blendMode: 'multiply',
  };
  return {
    doc: documentOf(1, 1, [pixelLayer('outside'), groupLayer('g1', [middle])]),
    buffers: buffersOf({
      'outside-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
      'green-pixels': rgbaPixels([GREEN]),
    }),
  };
}

/** A clipped opaque red layer over a half-alpha blue base. */
export function clippedAlphaFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(1, 1, [pixelLayer('base'), pixelLayer('red', { clipped: true })]),
    buffers: buffersOf({
      'base-pixels': rgbaPixels([SEMI_BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}

/** Opaque black below a half-opacity blue base and an opaque clipped red layer. */
export function clippingBaseOpacityFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(1, 1, [
      pixelLayer('bottom'),
      pixelLayer('base', { opacity: 0.5 }),
      pixelLayer('red', { clipped: true }),
    ]),
    buffers: buffersOf({
      'bottom-pixels': rgbaPixels([BLACK]),
      'base-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}

/** Visible document content below a hidden clipping base and a visible clipped layer. */
export function hiddenClippingBaseFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(1, 1, [
      pixelLayer('outside'),
      pixelLayer('base', { visible: false }),
      pixelLayer('red', { clipped: true }),
    ]),
    buffers: buffersOf({
      'outside-pixels': rgbaPixels([GREY]),
      'base-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}

/** A Normal group as a clipping base: only its one-pixel-wide child defines coverage. */
export function groupClippingBaseFixture(): GroupCompositingFixture {
  return {
    doc: documentOf(2, 1, [
      pixelLayer('bottom', { width: 2 }),
      normalGroup('base-group', [pixelLayer('base-inner')]),
      pixelLayer('red', { clipped: true, width: 2 }),
    ]),
    buffers: buffersOf({
      'bottom-pixels': solidRgba(2, 1, BLACK),
      'base-inner-pixels': rgbaPixels([BLUE]),
      'red-pixels': solidRgba(2, 1, RED),
    }),
  };
}

/** A half-opacity Pass Through group used as a clipping base. */
export function passThroughGroupClippingBaseFixture(): GroupCompositingFixture {
  const base: GroupLayer = {
    ...groupLayer('base-group', [pixelLayer('base-inner')]),
    opacity: 0.5,
  };
  return {
    doc: documentOf(1, 1, [pixelLayer('bottom'), base, pixelLayer('red', { clipped: true })]),
    buffers: buffersOf({
      'bottom-pixels': rgbaPixels([BLACK]),
      'base-inner-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}

/** A Normal group with a half-strength mask over opaque blue. */
export function maskedIsolatedGroupFixture(): GroupCompositingFixture {
  const group = normalGroup('masked', [pixelLayer('red')]);
  group.mask = { buffer: 'group-mask', enabled: true };
  return {
    doc: documentOf(1, 1, [pixelLayer('outside'), group]),
    buffers: buffersOf({
      'outside-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
      'group-mask': maskValues([128]),
    }),
  };
}

/** A Pass Through group with a half-strength mask over opaque blue. */
export function maskedPassThroughGroupFixture(): GroupCompositingFixture {
  const group = groupLayer('masked', [pixelLayer('red')]);
  group.mask = { buffer: 'group-mask', enabled: true };
  return {
    doc: documentOf(1, 1, [pixelLayer('outside'), group]),
    buffers: buffersOf({
      'outside-pixels': rgbaPixels([BLUE]),
      'red-pixels': rgbaPixels([RED]),
      'group-mask': maskValues([128]),
    }),
  };
}

/** Half-opacity Pass Through participation over a half-alpha blue backdrop. */
export function translucentPassThroughFixture(): GroupCompositingFixture {
  const group: GroupLayer = {
    ...groupLayer('pass', [pixelLayer('red', { opacity: 0.5 })]),
    opacity: 0.5,
  };
  return {
    doc: documentOf(1, 1, [pixelLayer('outside'), group]),
    buffers: buffersOf({
      'outside-pixels': rgbaPixels([SEMI_BLUE]),
      'red-pixels': rgbaPixels([RED]),
    }),
  };
}
