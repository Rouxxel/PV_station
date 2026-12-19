// CPU <-> GPU pixel helpers for the renderer: which buffers a layer list needs (and in what
// shape), a texture cache that uploads each buffer once per identity, and document-space
// readback. The straight <-> premultiplied conversion itself lives in gl/textures.ts and is
// reused here, never duplicated.

import { flatten } from '../core/document/tree.ts';
import type { BufferId, Layer, Rect } from '../core/document/types.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';

/** CPU copy of a buffer: straight RGBA8 for pixel layers, 8-bit alpha for masks. */
export type BufferPixels = Uint8ClampedArray | Uint8Array;

export type BufferMap = ReadonlyMap<BufferId, BufferPixels>;

/** How a buffer is stored on the GPU. Masks are always document-sized. */
export interface BufferSpec {
  readonly kind: 'rgba' | 'mask';
  readonly width: number;
  readonly height: number;
  /** A layer that references the buffer, for error messages. */
  readonly layerId: string;
}

export interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Every buffer referenced by `layers` (pixel buffers and masks, groups included) with the shape
 * it must have. A buffer referenced with two different shapes is a document error.
 */
export function bufferSpecs(
  layers: readonly Layer[],
  canvas: CanvasSize,
): Map<BufferId, BufferSpec> {
  const specs = new Map<BufferId, BufferSpec>();
  const add = (id: BufferId, spec: BufferSpec): void => {
    const existing = specs.get(id);
    if (!existing) {
      specs.set(id, spec);
      return;
    }
    if (
      existing.kind !== spec.kind ||
      existing.width !== spec.width ||
      existing.height !== spec.height
    ) {
      throw new RangeError(
        `Buffer ${id} is used as ${describe(existing)} by layer ${existing.layerId} and as ${describe(spec)} by layer ${spec.layerId}`,
      );
    }
  };
  for (const layer of flatten(layers)) {
    if (layer.kind === 'pixel') {
      add(layer.buffer, {
        kind: 'rgba',
        width: layer.width,
        height: layer.height,
        layerId: layer.id,
      });
    }
    if (layer.mask) {
      add(layer.mask.buffer, {
        kind: 'mask',
        width: canvas.width,
        height: canvas.height,
        layerId: layer.id,
      });
    }
  }
  return specs;
}

function describe(spec: BufferSpec): string {
  return `${spec.kind} ${spec.width}×${spec.height}`;
}

function expectedLength(spec: BufferSpec): number {
  return spec.width * spec.height * (spec.kind === 'rgba' ? 4 : 1);
}

function assertBufferLength(id: BufferId, spec: BufferSpec, pixels: BufferPixels): void {
  const expected = expectedLength(spec);
  if (pixels.length !== expected) {
    throw new RangeError(
      `Buffer ${id} of layer ${spec.layerId} has ${pixels.length} bytes, expected ${expected}`,
    );
  }
}

interface Entry {
  spec: BufferSpec;
  source: BufferPixels;
  /** Null after a context loss or pool change: re-uploaded from `source` on next use. */
  texture: PooledTexture | null;
}

/**
 * GPU textures for CPU buffers, keyed by `BufferId`. A buffer is uploaded again only when the
 * caller hands in a different array object (buffers are replaced, never mutated in place, by
 * the document model) or forces it with `set()`. Sources are kept so textures can be rebuilt
 * after a lost context.
 */
export class BufferTextures {
  private readonly entries = new Map<BufferId, Entry>();
  /** Number of texture uploads performed (instrumentation for tests). */
  uploads = 0;

  constructor(private pool: TexturePool) {}

  /**
   * Makes the cache hold exactly the buffers in `specs`, taken from `buffers`. Unchanged
   * identities are kept, new or replaced arrays are uploaded, unreferenced or missing buffers
   * are released (a missing buffer is reported when a layer actually needs it). Returns true
   * when anything changed.
   */
  sync(specs: ReadonlyMap<BufferId, BufferSpec>, buffers: BufferMap): boolean {
    let changed = false;
    for (const [id, entry] of this.entries) {
      const source = buffers.get(id);
      if (!specs.has(id) || source === undefined) {
        this.drop(id, entry);
        changed = true;
      }
    }
    for (const [id, spec] of specs) {
      const source = buffers.get(id);
      if (source === undefined) continue;
      const entry = this.entries.get(id);
      if (entry && entry.source === source && sameSpec(entry.spec, spec)) continue;
      this.set(id, spec, source);
      changed = true;
    }
    return changed;
  }

  /** Uploads `pixels` for `id` unconditionally, replacing any previous texture. */
  set(id: BufferId, spec: BufferSpec, pixels: BufferPixels): void {
    assertBufferLength(id, spec, pixels);
    const previous = this.entries.get(id);
    if (previous) this.drop(id, previous);
    const entry: Entry = { spec, source: pixels, texture: null };
    this.entries.set(id, entry);
    this.ensure(entry);
  }

  has(id: BufferId): boolean {
    return this.entries.has(id);
  }

  /** The CPU array the texture of `id` was uploaded from. */
  sourceOf(id: BufferId): BufferPixels | undefined {
    return this.entries.get(id)?.source;
  }

  specOf(id: BufferId): BufferSpec | undefined {
    return this.entries.get(id)?.spec;
  }

  /** Texture for `id`, re-uploading it first if it was invalidated. */
  texture(id: BufferId): PooledTexture | undefined {
    const entry = this.entries.get(id);
    return entry ? this.ensure(entry) : undefined;
  }

  /** Reads a buffer back from the GPU: straight RGBA8 for colour, raw bytes for masks. */
  read(id: BufferId, rect?: Rect): BufferPixels {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Buffer ${id} is not loaded in the renderer`);
    const texture = this.ensure(entry);
    return entry.spec.kind === 'rgba'
      ? readColour(this.pool, texture, rect)
      : this.pool.readbackMask(texture, rect);
  }

  /**
   * Forgets every texture without deleting it and switches to `pool` (after a context loss or
   * a new context). Sources stay, so textures come back lazily.
   */
  rebind(pool: TexturePool): void {
    this.pool = pool;
    for (const entry of this.entries.values()) entry.texture = null;
  }

  /** Releases every texture and forgets every buffer. */
  dispose(): void {
    for (const [id, entry] of this.entries) this.drop(id, entry);
  }

  private ensure(entry: Entry): PooledTexture {
    if (!entry.texture) {
      const { spec, source } = entry;
      entry.texture =
        spec.kind === 'rgba'
          ? this.pool.upload(source, spec.width, spec.height)
          : this.pool.uploadMask(source, spec.width, spec.height);
      this.uploads++;
    }
    return entry.texture;
  }

  private drop(id: BufferId, entry: Entry): void {
    if (entry.texture) this.pool.release(entry.texture);
    this.entries.delete(id);
  }
}

function sameSpec(a: BufferSpec, b: BufferSpec): boolean {
  return a.kind === b.kind && a.width === b.width && a.height === b.height;
}

/**
 * Reads a premultiplied colour texture (a layer or a document composite) back as straight
 * RGBA8, whole or a sub-rectangle in the texture's own (document or layer) space.
 */
export function readColour(
  pool: TexturePool,
  texture: PooledTexture,
  rect?: Rect,
): Uint8ClampedArray {
  return pool.readback(texture, rect);
}
