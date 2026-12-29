import type { Page } from '@playwright/test';
import type { Document, Layer } from '../../src/core/document/types';
import type { BenchDocumentSpec, BenchLayerSpec } from './fixtures';

type DocumentsModule = typeof import('../../src/state/actions/documents');

export async function createBenchmarkDocument(
  page: Page,
  spec: BenchDocumentSpec,
): Promise<string> {
  return page.evaluate(async (documentSpec) => {
    const documents = (await import(
      '/src/state/actions/documents.ts' as string
    )) as DocumentsModule;

    const seedOf = (id: string): number => {
      let seed = 0x9e3779b9;
      for (let i = 0; i < id.length; i++) seed = Math.imul(seed ^ id.charCodeAt(i), 16777619) >>> 0;
      return seed >>> 0;
    };
    // Photographic-like layers: smooth gradients plus low-amplitude sensor noise. They exercise
    // the same sized textures and blend shaders on every pixel while representing compressible
    // image data honestly; flat content would make history look artificially cheap.
    const makePixels = (seed: number): Uint8ClampedArray => {
      const { width, height } = documentSpec;
      let random = seed >>> 0 || 1;
      const next = (): number => {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        return random >>> 0;
      };
      const redBias = seed & 31;
      const greenBias = (seed >>> 8) & 31;
      const blueBias = (seed >>> 16) & 31;
      const pixels = new Uint8ClampedArray(width * height * 4);
      let offset = 0;
      for (let y = 0; y < height; y++) {
        const gy = (y / height) * 255;
        for (let x = 0; x < width; x++) {
          const gx = (x / width) * 255;
          const noise = next();
          pixels[offset] = gx * 0.75 + redBias + ((noise & 0xf) - 8);
          pixels[offset + 1] = gy * 0.75 + greenBias + (((noise >>> 4) & 0xf) - 8);
          pixels[offset + 2] = (gx + gy) * 0.4 + blueBias + (((noise >>> 8) & 0xf) - 8);
          pixels[offset + 3] = 255;
          offset += 4;
        }
      }
      return pixels;
    };
    // Masks are mostly smooth in real documents: a radial falloff modulated by broad waves.
    const makeMask = (seed: number): Uint8Array => {
      const { width, height } = documentSpec;
      const phase = (seed % 628) / 100;
      const mask = new Uint8Array(width * height);
      let offset = 0;
      for (let y = 0; y < height; y++) {
        const ny = (y / height) * 2 - 1;
        for (let x = 0; x < width; x++) {
          const nx = (x / width) * 2 - 1;
          const radius = Math.min(1, Math.hypot(nx, ny));
          const wave = Math.sin(nx * 4 + phase) * Math.cos(ny * 3 - phase);
          const value = 64 + (1 - radius) * 150 + wave * 32;
          mask[offset++] = Math.max(0, Math.min(255, Math.round(value)));
        }
      }
      return mask;
    };

    const buffers = new Map<string, Uint8ClampedArray | Uint8Array>();
    const layerFor = (specLayer: BenchLayerSpec): Layer => {
      const base = {
        id: specLayer.id,
        name: specLayer.id,
        visible: true,
        locked: false,
        mask: null,
        clipped: false,
      };
      if (specLayer.kind === 'pixel') {
        const buffer = `${specLayer.id}-pixels`;
        buffers.set(buffer, makePixels(seedOf(specLayer.id)));
        const mask = specLayer.mask ? { buffer: `${specLayer.id}-mask`, enabled: true } : null;
        if (mask) buffers.set(mask.buffer, makeMask(seedOf(specLayer.id)));
        return {
          ...base,
          kind: 'pixel',
          opacity: specLayer.opacity,
          mask,
          clipped: specLayer.clipped,
          blendMode: specLayer.blendMode,
          buffer,
          width: documentSpec.width,
          height: documentSpec.height,
          offsetX: 0,
          offsetY: 0,
        };
      }
      if (specLayer.kind === 'adjustment') {
        return {
          ...base,
          kind: 'adjustment',
          opacity: 1,
          blendMode: 'normal',
          adjustment: specLayer.adjustment,
        };
      }
      return {
        ...base,
        kind: 'group',
        opacity: 1,
        blendMode: specLayer.blendMode,
        children: specLayer.children.map(layerFor),
        collapsed: false,
      };
    };

    const doc: Document = {
      id: 'prd-4k-benchmark',
      name: 'PRD 4K benchmark',
      width: documentSpec.width,
      height: documentSpec.height,
      ppi: 72,
      layers: documentSpec.layers.map(layerFor),
      activeLayerId: documentSpec.sliderLayerId,
      selectedLayerIds: [documentSpec.sliderLayerId],
      selection: null,
      guides: [],
      guidesLocked: false,
      colorSpace: 'srgb-8',
    };
    return documents.openLoadedDocument({
      doc,
      buffers,
      name: doc.name,
      filePath: '/virtual/prd-4k-benchmark.pvs',
    });
  }, spec);
}
