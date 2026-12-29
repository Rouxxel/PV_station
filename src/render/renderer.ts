// Renderer: owns the WebGL2 context of one canvas and turns a Document + Viewport into pixels.
//
// Frame = document composite (GpuCompositor, cached until the document or a buffer changes)
// presented through the viewport over a screen-space transparency checkerboard, followed by the
// overlay passes in `order`. Outside the document the canvas stays transparent so the CSS
// pasteboard shows through. Nothing is drawn when nothing changed: `render()` is cheap to call
// on every animation frame.
//
// Overlay passes self-register: every `./passes/*.pass.ts` module exporting `pass` is collected
// here (adding a pass adds a file; this aggregator never changes).
//
// Stroke sessions (brush/eraser): `beginStroke` starts a BrushEngine stroke on a loaded layer or
// mask buffer, `addStrokeDabs` stamps dabs and the next frame composites the in-progress result
// in place of that buffer, `endStroke` reads the changed rectangle back (straight RGBA8 or raw
// mask bytes) for the caller to commit. The buffer's own texture is never written.
//
// Mask view: `setMaskView(bufferId)` replaces the document composite with that mask as greyscale
// (a preview mode, not part of the document); a stroke on the mask shows in it live.
//
// Quick Mask: `setQuickMask({ id, pixels })` loads a document-sized 8-bit buffer that is not part
// of the layer tree as a paintable mask buffer under `id` (stroke sessions accept it like a layer
// mask). It never enters the composite: overlay passes get its texture (the in-progress stroke
// result while one is open) as `quickMask`, and the selection is hidden from them meanwhile.
//
// Fills: `fillPixels(block, coverage, fill)` runs the fill pass (`shaders/fill.glsl.ts`) on a
// block of CPU pixels (straight RGBA8 or mask bytes) and returns the filled block. It needs no
// document, so a headless renderer can serve Edit > Fill / Stroke and the Gradient tool (a
// `GradientFill` selects the linear/radial source; its points are in target pixels and its
// `origin` places the block in the target).
//
// Free Transform: `setTransformPreview(preview)` replaces one pixel buffer in the composite with
// `resample(source, inverse)` (the `Resampler` pass, run from the untouched source texture
// whenever the preview changes) composited over the preview's `base` (the layer without the
// lifted pixels). The buffer's own texture is never written; null ends the preview. While a
// preview is set the overlay passes see no selection (the transform box replaces the ants).

import { clipRect, unionRect, type Dab } from '../core/brush/dabs.ts';
import type {
  AdjustmentLayer,
  AdjustmentParams,
  BufferId,
  Document,
  Layer,
  LayerId,
  PixelLayer,
  Rect,
} from '../core/document/types.ts';
import { flatten } from '../core/document/tree.ts';
import { fillGrey, type FillBlock } from '../core/fill/fillReference.ts';
import { isGradientFill, type BlockFill } from '../core/fill/gradient.ts';
import type { ResampleMethod } from '../core/geometry/resample.ts';
import { docToClipMatrix, type Mat3, type Viewport } from '../core/geometry/viewport.ts';
import { BrushEngine, type StrokeParams } from './brushEngine.ts';
import { GpuCompositor, type CompositeCacheInput } from './compositor.ts';
import {
  LiveAdjustmentPreviewPass,
  type LiveExtendedAdjustmentLayer,
} from './liveAdjustmentPreview.ts';
import { createGlContext, type GlCapabilities, type GlContext } from './gl/context.ts';
import {
  createProgram,
  drawFullscreenTriangle,
  FULLSCREEN_VERTEX_SHADER,
  type Program,
} from './gl/program.ts';
import { TexturePool, type PooledTexture } from './gl/textures.ts';
import {
  BufferTextures,
  bufferSpecs,
  readColour,
  type BufferMap,
  type BufferPixels,
  type BufferSpec,
  type CanvasSize,
} from './pixels.ts';
import { Resampler } from './resampler.ts';
import { PRESENT_FRAGMENT_SHADER, PRESENT_VERTEX_SHADER } from './shaders/composite.glsl.ts';
import { BLEND_MODE_INDEX, FILL_FRAGMENT_SHADER, FILL_SOURCE } from './shaders/fill.glsl.ts';
import { MAX_LIVE_EXTENDED_SUFFIX } from './shaders/liveAdjustment.glsl.ts';

/** What an overlay pass gets to draw with, onto the default framebuffer after the composite. */
export interface OverlayPassContext {
  readonly gl: WebGL2RenderingContext;
  readonly viewport: Viewport;
  /** Document → clip space for this frame (`docToClipMatrix(viewport)`). */
  readonly docToClip: Mat3;
  readonly document: Document | null;
  /**
   * The Quick Mask buffer (r8, document-sized, 1 = selected) while Quick Mask is on, else null.
   * While it is on, `document.selection` is null (the overlay replaces the marching ants).
   */
  readonly quickMask: WebGLTexture | null;
}

/** A buffer outside the layer tree shown as the Quick Mask overlay (see `setQuickMask`). */
export interface QuickMaskBuffer {
  readonly id: BufferId;
  /** Document-sized 8-bit coverage. */
  readonly pixels: BufferPixels;
}

export interface OverlayPass {
  readonly id: string;
  /** Lower draws first. */
  readonly order: number;
  draw(ctx: OverlayPassContext): void;
  /** True when the pass needs a redraw even though the document and viewport did not change. */
  isDirty?(): boolean;
  /**
   * Registers a listener called when the pass wants a new frame by itself (an animation step, a
   * preview change); returns the unsubscribe function.
   */
  subscribe?(onChange: () => void): () => void;
}

export interface RendererStats {
  /** GL draw calls issued (composite layers, presentation, overlay passes). */
  drawCount: number;
  /** Compositor runs (document composites and `compositeLayers`). */
  compositeCount: number;
  /** Buffer uploads to the GPU. */
  uploadCount: number;
  /** Frames actually drawn by `render()`. */
  frameCount: number;
  /** Document composites that reused the cached composite below the edited layer. */
  cacheHits: number;
  /** Document composites that recomposited from the bottom (with caching on). */
  cacheMisses: number;
  /** Dirty stroke regions recomputed and patched into the retained document composite. */
  patchCount: number;
}

export interface RendererOptions {
  /** Serve RGBA16F requests with premultiplied RGBA8 even when float targets exist. */
  forceRgba8?: boolean;
  /** Overlay passes to use instead of the auto-registered `./passes/*.pass.ts` modules. */
  passes?: readonly OverlayPass[];
  /**
   * Cache the composite of the layers below the one being edited and resume compositing from
   * it (default true). Output is byte-identical either way; tests disable it to compare.
   */
  compositeCache?: boolean;
}

/** Checkerboard greys (#A0A0A0 / #808080) and cell size in screen (CSS) pixels. */
export const CHECKER_LIGHT = 0xa0;
export const CHECKER_DARK = 0x80;
export const CHECKER_CELL_SCREEN_PX = 8;

const COMPOSITE_UNIT = 0;

const passModules = import.meta.glob<{ pass: OverlayPass }>('./passes/*.pass.ts', {
  eager: true,
});

/** The auto-registered overlay passes, sorted by `order` (then `id` for a stable order). */
export function registeredPasses(): OverlayPass[] {
  return sortPasses(Object.values(passModules).map((module) => module.pass));
}

function sortPasses(passes: readonly OverlayPass[]): OverlayPass[] {
  return [...passes].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/**
 * The layer tree the composite should use while a control preview is live. Only the adjustment
 * object on the matching path is copied; the document itself and every other layer stay shared.
 */
function withAdjustmentPreview(
  layers: readonly Layer[],
  preview: AdjustmentRenderPreview | null,
): readonly Layer[] {
  if (!preview) return layers;
  let changed = false;
  const next = layers.map((layer): Layer => {
    if (layer.id === preview.layerId && layer.kind === 'adjustment') {
      changed = true;
      return {
        ...layer,
        adjustment: { ...layer.adjustment, params: preview.params } as AdjustmentParams,
      };
    }
    if (layer.kind === 'group') {
      const children = withAdjustmentPreview(layer.children, preview);
      if (children !== layer.children) {
        changed = true;
        return { ...layer, children: [...children] };
      }
    }
    return layer;
  });
  return changed ? next : layers;
}

interface LiveAdjustmentPlan {
  readonly index: number;
  readonly adjustment: AdjustmentLayer;
  readonly extendedSuffix: readonly LiveExtendedAdjustmentLayer[];
  /** The one visible simple pixel layer above the adjustment, or null when there is none. */
  readonly pixel: PixelLayer | null;
}

interface PreparedLiveAdjustment {
  readonly below: PooledTexture | null;
  readonly adjustment: AdjustmentLayer;
  readonly adjustmentMask: PooledTexture | null;
  readonly extendedSuffix: readonly LiveExtendedAdjustmentLayer[];
  readonly pixel: PixelLayer | null;
  readonly pixelTexture: PooledTexture | null;
  readonly pixelMask: PooledTexture | null;
}

function outsideDocument(layer: PixelLayer, doc: Document): boolean {
  return (
    layer.offsetX >= doc.width ||
    layer.offsetY >= doc.height ||
    layer.offsetX + layer.width <= 0 ||
    layer.offsetY + layer.height <= 0
  );
}

function isNormalUnmaskedExtended(layer: AdjustmentLayer): layer is LiveExtendedAdjustmentLayer {
  switch (layer.adjustment.type) {
    case 'hsl':
    case 'curves':
    case 'levels':
    case 'exposure':
      return false;
    default:
      return layer.blendMode === 'normal' && !layer.mask?.enabled;
  }
}

/**
 * The screen-space path supports one simple trailing pixel layer, or a bounded sequence of
 * normal, unmasked extended adjustments. Groups and clipping remain on the document-space walk.
 */
function liveAdjustmentPlan(
  layers: readonly Layer[],
  preview: AdjustmentRenderPreview,
  doc: Document,
): LiveAdjustmentPlan | null {
  const index = layers.findIndex((layer) => layer.id === preview.layerId);
  const layer = index >= 0 ? layers[index] : undefined;
  if (!layer || layer.kind !== 'adjustment' || layer.clipped || !layer.visible) return null;
  const adjustment: AdjustmentLayer = {
    ...layer,
    adjustment: { ...layer.adjustment, params: preview.params } as AdjustmentParams,
  };

  let pixel: PixelLayer | null = null;
  const extendedSuffix: LiveExtendedAdjustmentLayer[] = [];
  for (let above = index + 1; above < layers.length; above++) {
    const candidate = layers[above]!;
    // Clipping-chain membership is structural even when the clipped member itself is hidden:
    // the member still makes its nearest unclipped base composite through the chain path. Groups
    // need the general compositing walk too.
    if (candidate.clipped || candidate.kind === 'group') return null;
    if (!candidate.visible) continue;
    if (candidate.kind === 'adjustment') {
      if (
        pixel ||
        !isNormalUnmaskedExtended(adjustment) ||
        !isNormalUnmaskedExtended(candidate) ||
        extendedSuffix.length >= MAX_LIVE_EXTENDED_SUFFIX
      ) {
        return null;
      }
      extendedSuffix.push(candidate);
    } else {
      if (!Number.isInteger(candidate.offsetX) || !Number.isInteger(candidate.offsetY)) return null;
      if (candidate.opacity <= 0 || outsideDocument(candidate, doc)) continue;
      if (pixel || extendedSuffix.length > 0) return null;
      pixel = candidate;
    }
  }
  return { index, adjustment, extendedSuffix, pixel };
}

/** The changed pixels of a finished stroke, in the buffer's own space. */
export interface StrokeReadback {
  rect: Rect;
  /** Straight RGBA8 for pixel layers, raw 8-bit values for masks; `rect`-sized. */
  pixels: BufferPixels;
}

/** A render-only adjustment parameter override used by live control drags. */
export interface AdjustmentRenderPreview {
  readonly layerId: LayerId;
  readonly params: AdjustmentParams['params'];
}

/** A Free Transform preview: what to draw in place of one pixel buffer (see the header). */
export interface TransformPreview {
  readonly bufferId: BufferId;
  /** Buffer-sized straight RGBA8 under the transformed pixels, or null = transparent. */
  readonly base: BufferPixels | null;
  /** The untouched source pixels (straight RGBA8). */
  readonly source: {
    readonly pixels: BufferPixels;
    readonly width: number;
    readonly height: number;
  };
  /** Buffer pixel -> source pixel. */
  readonly inverse: Mat3;
  readonly method: ResampleMethod;
}

/** GPU copies of a transform preview's source and base, kept while their arrays stay the same. */
interface TransformTextures {
  source: BufferPixels;
  sourceTexture: PooledTexture;
  base: BufferPixels | null;
  baseTexture: PooledTexture | null;
}

/** Ids of the two-layer stack that merges a transform preview over its base. */
const TRANSFORM_BASE_ID = 'transform-preview.base';
const TRANSFORM_FLOAT_ID = 'transform-preview.float';

/** Per-context GL objects; rebuilt on attach and after a context restore. */
interface GlState {
  readonly pool: TexturePool;
  readonly compositor: GpuCompositor;
  readonly brush: BrushEngine;
  readonly present: Program;
  readonly liveAdjustmentPreview: LiveAdjustmentPreviewPass;
  readonly quad: WebGLVertexArrayObject;
}

export class Renderer {
  readonly stats: RendererStats = {
    drawCount: 0,
    compositeCount: 0,
    uploadCount: 0,
    frameCount: 0,
    cacheHits: 0,
    cacheMisses: 0,
    patchCount: 0,
  };

  private readonly passes: readonly OverlayPass[];
  private readonly forceRgba8: boolean;
  private readonly compositeCache: boolean;
  private context: GlContext | null = null;
  private state: GlState | null = null;
  private buffers: BufferTextures | null = null;
  private doc: Document | null = null;
  private sources: BufferMap = new Map();
  private viewport: Viewport | null = null;
  /** Cached document composite; null when it must be recomputed. */
  private composite: PooledTexture | null = null;
  private frameDirty = true;
  /** The stroke session in progress: its buffer and the CPU array the target came from. */
  private stroke: { bufferId: BufferId; source: BufferPixels | undefined } | null = null;
  /** Document-space pixels of the retained composite that newer stroke dabs have invalidated. */
  private strokeCompositeDirty: Rect | null = null;
  /** Mask shown alone instead of the composite (mask view), or null. */
  private maskView: BufferId | null = null;
  /** The Quick Mask buffer, or null outside Quick Mask. */
  private quickMask: QuickMaskBuffer | null = null;
  /** Fill pass program, compiled on first use (per context). */
  private fillProgram: Program | null = null;
  /** Live adjustment params substituted into the layer tree without editing the document. */
  private adjustmentPreview: AdjustmentRenderPreview | null = null;
  /** The Free Transform preview, its uploaded inputs and its cached result (per context). */
  private transform: TransformPreview | null = null;
  private transformTextures: TransformTextures | null = null;
  private transformResult: PooledTexture | null = null;
  private resampler: Resampler | null = null;
  /**
   * Versions feeding the composite-cache layer keys: bumped whenever the stroke preview or the
   * transform preview can produce different pixels, so a key only stays equal when the layer
   * composites identically. Buffer arrays (replaced, never mutated) get identity tokens.
   */
  private strokeVersion = 0;
  private transformVersion = 0;
  private readonly bufferTokens = new WeakMap<BufferPixels, number>();
  private nextBufferToken = 1;

  constructor(options: RendererOptions = {}) {
    this.forceRgba8 = options.forceRgba8 ?? false;
    this.compositeCache = options.compositeCache ?? true;
    this.passes = sortPasses(options.passes ?? registeredPasses());
  }

  /** True when colour targets are premultiplied RGBA8 instead of RGBA16F (status warning). */
  get floatFallback(): boolean {
    return this.requireState().pool.floatFallback;
  }

  get canvas(): HTMLCanvasElement | null {
    return this.context?.canvas ?? null;
  }

  /** Calls `listener` whenever an overlay pass asks for a new frame; returns the unsubscribe. */
  subscribePasses(listener: () => void): () => void {
    const unsubscribes = this.passes.map((pass) => pass.subscribe?.(listener));
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe?.();
    };
  }

  /** Creates the GL context on `canvas`. Re-attaching moves every buffer to the new context. */
  attach(canvas: HTMLCanvasElement): void {
    if (this.context?.canvas === canvas) return;
    this.releaseGl(true);
    this.context = createGlContext(canvas, {
      onLost: () => this.releaseGl(false),
      onRestored: (caps) => this.buildGl(caps),
    });
    this.buildGl(this.context.caps);
  }

  /**
   * Sets the document and the CPU copies of its buffers. Buffers are uploaded only when their
   * array identity changed (the document model replaces buffers, it never mutates them), and
   * textures of buffers the document no longer references are released.
   */
  setDocument(doc: Document | null, buffers: BufferMap): void {
    const changed = this.syncBuffers(doc, buffers);
    this.sources = buffers;
    if (doc !== this.doc || changed) {
      const previous = this.doc;
      this.doc = doc;
      // Document updates are immutable, so an unchanged layer array means selection/state metadata
      // changed but the composite input did not. Keep the expensive texture in that case; overlay
      // passes still need a frame because selection and guides are document metadata.
      const sameComposite =
        doc !== null &&
        previous !== null &&
        doc.width === previous.width &&
        doc.height === previous.height &&
        doc.layers === previous.layers &&
        doc.colorSpace === previous.colorSpace;
      if (changed || !sameComposite) this.invalidateComposite();
      else this.frameDirty = true;
    }
  }

  /**
   * Substitutes live adjustment params for one layer in the composite, or clears that override
   * with null. This is render state only: the document and its undo history keep the committed
   * params until the control gesture ends.
   */
  setAdjustmentPreview(preview: AdjustmentRenderPreview | null): void {
    if (preview === this.adjustmentPreview) return;
    this.adjustmentPreview = preview;
    this.invalidateComposite();
  }

  /**
   * Loads (or, with null, drops) the Quick Mask buffer: paintable through a stroke session under
   * `buffer.id`, drawn by overlay passes only. Ignored while its size is not the document's.
   */
  setQuickMask(buffer: QuickMaskBuffer | null): void {
    const current = this.quickMask;
    if (current?.id === buffer?.id && current?.pixels === buffer?.pixels) return;
    this.quickMask = buffer;
    this.syncBuffers(this.doc, this.sources);
    this.frameDirty = true;
  }

  /** Syncs the textures to `doc`'s buffers plus the Quick Mask; true when anything changed. */
  private syncBuffers(doc: Document | null, buffers: BufferMap): boolean {
    const textures = this.buffers;
    if (!textures) return false;
    const before = textures.uploads;
    const specs = doc ? bufferSpecs(doc.layers, doc) : new Map<BufferId, BufferSpec>();
    let sources = buffers;
    const quickMask = this.quickMask;
    if (doc && quickMask && quickMask.pixels.length === doc.width * doc.height) {
      specs.set(quickMask.id, {
        kind: 'mask',
        width: doc.width,
        height: doc.height,
        layerId: 'quick-mask',
      });
      sources = new Map(buffers).set(quickMask.id, quickMask.pixels);
    }
    const changed = textures.sync(specs, sources);
    this.stats.uploadCount += textures.uploads - before;
    this.dropStaleStroke();
    return changed;
  }

  /**
   * Shows the mask buffer `bufferId` alone, as greyscale, instead of the document composite
   * (null = normal view). Ignored while the current document has no such mask.
   */
  setMaskView(bufferId: BufferId | null): void {
    if (this.maskView === bufferId) return;
    this.maskView = bufferId;
    this.invalidateComposite();
  }

  /**
   * Shows `preview` (a Free Transform session) in place of its buffer, or ends the preview with
   * null. The source and base upload once per array; the resample re-runs per preview object.
   */
  setTransformPreview(preview: TransformPreview | null): void {
    if (preview === this.transform) return;
    const previous = this.transform;
    this.transform = preview;
    this.transformVersion++;
    this.releaseTransformResult();
    if (!preview || preview.bufferId !== previous?.bufferId) this.releaseTransformTextures();
    this.invalidateComposite();
  }

  setViewport(viewport: Viewport): void {
    if (this.viewport && sameViewport(this.viewport, viewport)) return;
    this.viewport = viewport;
    this.frameDirty = true;
  }

  /**
   * Resolves the screen-space live adjustment fast path, or returns null so the caller uses the
   * document-space composite. The fast path is deliberately narrow: no stroke/transform session,
   * no mask view, a root-level adjustment and a supported suffix. It still uses the same
   * cache key input as the normal walk, so any content change below the edit
   * rebuilds the borrowed prefix instead of sampling stale pixels.
   */
  private prepareLiveAdjustmentPreview(
    state: GlState,
    doc: Document,
  ): PreparedLiveAdjustment | null {
    const preview = this.adjustmentPreview;
    if (
      !preview ||
      !this.compositeCache ||
      this.maskView !== null ||
      this.stroke ||
      this.strokeCompositeDirty ||
      this.transform
    ) {
      return null;
    }
    const plan = liveAdjustmentPlan(doc.layers, preview, doc);
    if (!plan) return null;
    // Repeated shader rounding near RGBA8 ties can diverge from UNORM8 render-target writes.
    if (state.pool.floatFallback && plan.extendedSuffix.length > 0) return null;

    const textures = this.requireBuffers();
    const uploadsBefore = textures.uploads;
    const lookup = (id: string) => textures.texture(id);
    const requireMask = (layer: Layer): PooledTexture | null => {
      if (!layer.mask?.enabled) return null;
      const texture = lookup(layer.mask.buffer);
      if (!texture) throw new Error(`Buffer ${layer.mask.buffer} of layer ${layer.id} is missing`);
      if (texture.width !== doc.width || texture.height !== doc.height) {
        throw new RangeError(`Mask of layer ${layer.id} must be ${doc.width}×${doc.height}`);
      }
      return texture;
    };
    try {
      const layersForComposite = withAdjustmentPreview(doc.layers, preview);
      const cache: CompositeCacheInput = {
        scope: doc.id,
        layerKeys: this.layerKeys(layersForComposite),
      };
      const below = state.compositor.compositePrefix(
        layersForComposite,
        doc,
        lookup,
        cache,
        plan.index,
      );
      this.stats.compositeCount++;
      let pixelTexture: PooledTexture | null = null;
      let pixelMask: PooledTexture | null = null;
      if (plan.pixel) {
        pixelTexture = lookup(plan.pixel.buffer) ?? null;
        if (!pixelTexture) {
          throw new Error(`Buffer ${plan.pixel.buffer} of layer ${plan.pixel.id} is missing`);
        }
        pixelMask = requireMask(plan.pixel);
      }
      return {
        below,
        adjustment: plan.adjustment,
        adjustmentMask: requireMask(plan.adjustment),
        extendedSuffix: plan.extendedSuffix,
        pixel: plan.pixel,
        pixelTexture,
        pixelMask,
      };
    } finally {
      this.stats.uploadCount += textures.uploads - uploadsBefore;
    }
  }

  /**
   * Draws the frame if anything changed since the last one. Returns true when it drew.
   * Throws the compositor's errors (e.g. `NotYetSupportedError`) for unsupported documents.
   */
  render(): boolean {
    const context = this.context;
    const state = this.state;
    const viewport = this.viewport;
    if (!context || !state || context.isLost() || !viewport) return false;
    const passDirty = this.passes.some((pass) => pass.isDirty?.() === true);
    if (!this.frameDirty && !passDirty) return false;

    const { gl, canvas } = context;
    const width = Math.round(viewport.canvasWidth);
    const height = Math.round(viewport.canvasHeight);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    if (width === 0 || height === 0) {
      this.frameDirty = false;
      return false;
    }

    const doc = this.doc;
    const livePreview = doc ? this.prepareLiveAdjustmentPreview(state, doc) : null;
    const composite = doc && !livePreview ? this.documentComposite() : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const docToClip = docToClipMatrix(viewport);
    if (doc && livePreview) {
      state.liveAdjustmentPreview.draw({
        docWidth: doc.width,
        docHeight: doc.height,
        docToClip,
        canvasHeight: Math.round(viewport.canvasHeight),
        checkerSize: CHECKER_CELL_SCREEN_PX * viewport.devicePixelRatio,
        checkerLight: grey(CHECKER_LIGHT),
        checkerDark: grey(CHECKER_DARK),
        halfIntermediate: !state.pool.floatFallback,
        below: livePreview.below,
        adjustment: livePreview.adjustment,
        adjustmentMask: livePreview.adjustmentMask,
        extendedSuffix: livePreview.extendedSuffix,
        pixel:
          livePreview.pixel && livePreview.pixelTexture
            ? {
                layer: livePreview.pixel,
                texture: livePreview.pixelTexture,
                mask: livePreview.pixelMask,
              }
            : null,
      });
    } else if (doc && composite) {
      this.present(state, composite, doc, viewport, docToClip);
    }
    const quickMask = this.quickMaskTexture(state);
    const hideSelection = (quickMask !== null || this.transform !== null) && !!this.doc?.selection;
    const passDoc = hideSelection && this.doc ? { ...this.doc, selection: null } : this.doc;
    const ctx: OverlayPassContext = { gl, viewport, docToClip, document: passDoc, quickMask };
    for (const pass of this.passes) {
      pass.draw(ctx);
      this.stats.drawCount++;
    }
    this.frameDirty = false;
    this.stats.frameCount++;
    return true;
  }

  /**
   * Replaces the pixels of a buffer the current document references and uploads them now.
   * The next `setDocument` call is authoritative again for every buffer it lists.
   */
  uploadBuffer(id: string, pixels: BufferPixels): void {
    const textures = this.requireBuffers();
    const spec = this.doc ? bufferSpecs(this.doc.layers, this.doc).get(id) : undefined;
    if (!spec) throw new Error(`Buffer ${id} is not referenced by the current document`);
    textures.set(id, spec, pixels);
    this.stats.uploadCount++;
    this.dropStaleStroke();
    this.invalidateComposite();
  }

  /** True while a stroke session is open. */
  get stroking(): boolean {
    return this.stroke !== null;
  }

  /**
   * Opens a stroke session on a buffer of the current document (pixel layer or mask). Dab
   * coordinates are that buffer's pixels. Returns false when there is no live GL context or the
   * buffer is not loaded. An open session is cancelled first.
   */
  beginStroke(bufferId: BufferId, params: StrokeParams): boolean {
    this.cancelStroke();
    const state = this.state;
    const buffers = this.buffers;
    if (!state || !buffers || this.context?.isLost() !== false) return false;
    const target = buffers.texture(bufferId);
    if (!target) return false;
    state.brush.beginStroke(target, params);
    this.stroke = { bufferId, source: buffers.sourceOf(bufferId) };
    this.strokeVersion++;
    return true;
  }

  /** Stamps dabs into the open session; the next `render()` shows them. */
  addStrokeDabs(dabs: readonly Dab[]): void {
    const state = this.state;
    if (!this.stroke || !state) return;
    if (dabs.length === 0) {
      // Brush spacing can advance the stroke without adding pixels on this input sample. Repaint
      // anyway so every stroke input is acknowledged on the next display frame; the composite is
      // unchanged and reused, so this is only the final canvas pass.
      this.frameDirty = true;
      return;
    }
    const added = state.brush.addDabs(dabs);
    this.strokeVersion++;
    // The Quick Mask is not in the composite: only the overlay needs a new frame.
    if (this.stroke.bufferId === this.quickMask?.id) {
      this.frameDirty = true;
      return;
    }
    this.markStrokeCompositeDirty(added);
  }

  /**
   * Closes the session and reads back the pixels it changed (the stroke's dirty rect), or null
   * when no dab touched the buffer or the session was lost (context loss, buffer replaced).
   */
  endStroke(): StrokeReadback | null {
    const state = this.state;
    const stroke = this.stroke;
    this.stroke = null;
    if (stroke) this.strokeVersion++;
    if (!stroke || !state || !state.brush.active) return null;
    const { texture, dirtyRect } = state.brush.endStroke();
    try {
      if (!dirtyRect) return null;
      const pixels =
        texture.format === 'r8'
          ? state.pool.readbackMask(texture, dirtyRect)
          : readColour(state.pool, texture, dirtyRect);
      return { rect: dirtyRect, pixels };
    } finally {
      state.pool.release(texture);
      this.invalidateComposite();
    }
  }

  /** Drops the open session (if any) without reading anything back. */
  cancelStroke(): void {
    if (!this.stroke) return;
    this.stroke = null;
    this.strokeVersion++;
    this.state?.brush.cancelStroke();
    this.invalidateComposite();
  }

  /**
   * Reads a buffer back from its GPU texture, in its own space: straight RGBA8 for pixel
   * layers (colour under alpha 0 reads as 0), raw 8-bit values for masks.
   */
  readBuffer(id: string, rect?: Rect): BufferPixels {
    this.requireState();
    return this.requireBuffers().read(id, rect);
  }

  /** The document composite (or a document-space `rect` of it) as straight RGBA8. */
  readComposite(rect?: Rect): Uint8ClampedArray {
    const state = this.requireState();
    if (!this.doc) throw new Error('No document is set');
    return readColour(state.pool, this.documentComposite(), rect);
  }

  /**
   * Composites an arbitrary flat layer list of the current document's canvas size (merge
   * down, merge visible, flatten) and returns it as straight RGBA8, document-sized.
   * `buffers` supplies pixels for buffers the renderer does not hold or holds in another
   * version; everything else comes from the loaded textures.
   */
  compositeLayers(layers: readonly Layer[], buffers?: BufferMap): Uint8ClampedArray {
    const state = this.requireState();
    if (!this.doc) throw new Error('No document is set');
    const textures = this.requireBuffers();
    const canvas: CanvasSize = { width: this.doc.width, height: this.doc.height };
    const extra = new BufferTextures(state.pool);
    try {
      if (buffers) {
        const specs = bufferSpecs(layers, canvas);
        for (const [id, spec] of specs) {
          const pixels = buffers.get(id);
          if (pixels !== undefined && textures.sourceOf(id) !== pixels) {
            extra.set(id, spec, pixels);
          }
        }
        this.stats.uploadCount += extra.uploads;
      }
      const result = this.runCompositor(state, layers, canvas, (id) =>
        extra.has(id) ? extra.texture(id) : textures.texture(id),
      );
      try {
        return readColour(state.pool, result);
      } finally {
        state.pool.release(result);
      }
    } finally {
      extra.dispose();
    }
  }

  /**
   * Composites `fill` onto a block of pixels (straight RGBA8 or 8-bit mask values) through
   * `coverage` (block-sized bytes, null = everywhere) with the fill pass and returns the filled
   * block (same layout), or null without a live GL context. Matches `fillBlockReference` within
   * ±2/255 (exact for uncovered pixels on float targets; callers that need byte-exact untouched
   * pixels keep their own bytes where coverage is 0).
   */
  fillPixels(block: FillBlock, coverage: Uint8Array | null, fill: BlockFill): BufferPixels | null {
    const state = this.state;
    if (!state || this.context?.isLost() !== false) return null;
    const { gl } = this.requireContext();
    const { pixels, width, height, channels } = block;
    if (pixels.length !== width * height * channels) {
      throw new RangeError(
        `fill block has ${pixels.length} values, expected ${width * height * channels}`,
      );
    }
    if (coverage && coverage.length !== width * height) {
      throw new RangeError(`coverage has ${coverage.length} values, expected ${width * height}`);
    }
    const isMask = channels === 1;
    this.fillProgram ??= createProgram(gl, FULLSCREEN_VERTEX_SHADER, FILL_FRAGMENT_SHADER);
    const program = this.fillProgram;
    const { pool } = state;
    // Uploads and allocations rebind the active unit and the framebuffer: do them all first.
    gl.activeTexture(gl.TEXTURE0 + FILL_TARGET_UNIT);
    const target = isMask
      ? pool.uploadMask(pixels, width, height)
      : pool.upload(pixels, width, height);
    gl.activeTexture(gl.TEXTURE0 + FILL_COVERAGE_UNIT);
    const cover = coverage ? pool.uploadMask(coverage, width, height) : null;
    const result = pool.acquire(target.requestedFormat, width, height);
    this.stats.uploadCount += cover ? 2 : 1;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, result.framebuffer);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.colorMask(true, true, true, true);
      program.use();
      gl.activeTexture(gl.TEXTURE0 + FILL_TARGET_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      gl.activeTexture(gl.TEXTURE0 + FILL_COVERAGE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, cover?.texture ?? null);
      gl.uniform1i(program.uniform('u_target'), FILL_TARGET_UNIT);
      gl.uniform1i(program.uniform('u_coverage'), FILL_COVERAGE_UNIT);
      gl.uniform1i(program.uniform('u_useCoverage'), cover ? 1 : 0);
      gl.uniform1i(program.uniform('u_isMask'), isMask ? 1 : 0);
      gl.uniform1i(program.uniform('u_mode'), BLEND_MODE_INDEX[fill.blendMode]);
      if (isGradientFill(fill)) {
        const { shape, start, end, from, to } = fill.gradient;
        gl.uniform1i(
          program.uniform('u_source'),
          shape === 'linear' ? FILL_SOURCE.gradientLinear : FILL_SOURCE.gradientRadial,
        );
        gl.uniform2f(program.uniform('u_gradStart'), start.x, start.y);
        gl.uniform2f(program.uniform('u_gradEnd'), end.x, end.y);
        gl.uniform4f(
          program.uniform('u_color0'),
          from[0] / 255,
          from[1] / 255,
          from[2] / 255,
          from[3] / 255,
        );
        gl.uniform4f(
          program.uniform('u_color1'),
          to[0] / 255,
          to[1] / 255,
          to[2] / 255,
          to[3] / 255,
        );
        gl.uniform2i(program.uniform('u_origin'), fill.origin?.x ?? 0, fill.origin?.y ?? 0);
      } else {
        gl.uniform1i(program.uniform('u_source'), FILL_SOURCE.solid);
        gl.uniform3f(
          program.uniform('u_color'),
          fill.color[0] / 255,
          fill.color[1] / 255,
          fill.color[2] / 255,
        );
        gl.uniform1f(program.uniform('u_grey'), fillGrey(fill.color) / 255);
        gl.uniform2i(program.uniform('u_origin'), 0, 0);
      }
      gl.uniform1f(program.uniform('u_opacity'), Math.min(1, Math.max(0, fill.opacity)));
      drawFullscreenTriangle(gl);
      this.stats.drawCount++;
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0 + FILL_TARGET_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.useProgram(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return isMask ? pool.readbackMask(result) : pool.readback(result);
    } finally {
      pool.release(result);
      pool.release(target);
      if (cover) pool.release(cover);
    }
  }

  /** Releases every GL resource and detaches from the canvas. */
  dispose(): void {
    this.transform = null;
    this.releaseGl(true);
    this.buffers = null;
    this.doc = null;
    this.sources = new Map();
    this.viewport = null;
  }

  private documentComposite(): PooledTexture {
    const state = this.requireState();
    const doc = this.doc;
    if (!doc) throw new Error('No document is set');
    const textures = this.requireBuffers();
    const stroke = this.stroke;
    const transform = this.transform;
    const layersForComposite = withAdjustmentPreview(doc.layers, this.adjustmentPreview);
    const lookup = (id: string) => {
      if (stroke?.bufferId === id) return state.brush.previewTexture;
      if (transform?.bufferId === id) {
        return this.transformTexture(state, doc) ?? textures.texture(id);
      }
      return textures.texture(id);
    };
    if (!this.composite) {
      const maskView = this.maskView;
      const mask =
        maskView !== null && bufferSpecs(doc.layers, doc).get(maskView)?.kind === 'mask'
          ? lookup(maskView)
          : undefined;
      if (mask) {
        this.composite = state.compositor.maskView(mask, doc);
        this.stats.compositeCount++;
      } else {
        const cache = this.compositeCache
          ? { scope: doc.id, layerKeys: this.layerKeys(layersForComposite) }
          : undefined;
        this.composite = this.runCompositor(state, layersForComposite, doc, lookup, cache);
      }
      return this.composite;
    }

    // A stroke changes only its conservative dirty rectangle, and every compositing operation in
    // Phase 1 is pixel-local. Recompute exactly that rectangle through the same layer-stack walk
    // and copy it into the retained full composite, instead of recompositing every 4K layer on
    // every pointer frame. Operations outside the rectangle never read or write any other pixel,
    // so the result is identical to the full recomposite byte for byte.
    const dirty = this.strokeCompositeDirty;
    if (dirty) {
      try {
        this.patchCompositeRegion(state, doc, layersForComposite, lookup, dirty);
        this.strokeCompositeDirty = null;
      } catch (error) {
        // Never keep a composite whose dirty texels are unknown after a failed patch.
        this.invalidateComposite();
        throw error;
      }
    }
    return this.composite;
  }

  /** Copies one freshly recomputed dirty document rectangle into the retained composite. */
  private patchCompositeRegion(
    state: GlState,
    doc: Document,
    layers: readonly Layer[],
    lookup: (id: string) => PooledTexture | undefined,
    rect: Rect,
  ): void {
    const composite = this.composite;
    if (!composite) return;
    const result = this.runCompositor(state, layers, doc, lookup, undefined, rect);
    this.stats.patchCount++;
    const { gl } = this.requireContext();
    try {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, result.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, composite.framebuffer);
      gl.blitFramebuffer(
        rect.x,
        rect.y,
        rect.x + rect.width,
        rect.y + rect.height,
        rect.x,
        rect.y,
        rect.x + rect.width,
        rect.y + rect.height,
        gl.COLOR_BUFFER_BIT,
        gl.NEAREST,
      );
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      state.pool.release(result);
    }
  }

  /**
   * Marks the document-space footprint of newly stamped target pixels. Unknown or unsupported
   * previews fall back to the always-correct full invalidation; a footprint outside the document
   * cannot change the canvas and requests no frame.
   */
  private markStrokeCompositeDirty(added: Rect | null): void {
    if (!added) return;
    if (this.maskView !== null) {
      this.invalidateComposite();
      return;
    }
    const footprint = this.strokeDocumentFootprint(added);
    if (!footprint.known) {
      this.invalidateComposite();
      return;
    }
    if (!footprint.rect) return;
    if (!this.composite) {
      this.invalidateComposite();
      return;
    }
    this.strokeCompositeDirty = unionRect(this.strokeCompositeDirty, footprint.rect);
    this.frameDirty = true;
  }

  /** Every document-space rect through which the stroke target participates in the layer tree. */
  private strokeDocumentFootprint(rect: Rect): { known: boolean; rect: Rect | null } {
    const stroke = this.stroke;
    const doc = this.doc;
    if (!stroke || !doc) return { known: false, rect: null };
    let known = false;
    let footprint: Rect | null = null;
    for (const layer of flatten(doc.layers)) {
      if (layer.kind === 'pixel' && layer.buffer === stroke.bufferId) {
        if (!Number.isInteger(layer.offsetX) || !Number.isInteger(layer.offsetY)) {
          return { known: false, rect: null };
        }
        known = true;
        const moved = {
          x: rect.x + layer.offsetX,
          y: rect.y + layer.offsetY,
          width: rect.width,
          height: rect.height,
        };
        footprint = unionRect(footprint, clipRect(moved, doc.width, doc.height));
      }
      if (layer.mask?.buffer === stroke.bufferId) {
        known = true;
        footprint = unionRect(footprint, clipRect(rect, doc.width, doc.height));
      }
    }
    return { known, rect: footprint };
  }

  /**
   * The current transform preview as a buffer-sized texture: the source resampled through the
   * preview's inverse map, composited over its base. Undefined when the buffer is not a pixel
   * buffer of `doc`.
   */
  private transformTexture(state: GlState, doc: Document): PooledTexture | undefined {
    const preview = this.transform;
    if (!preview) return undefined;
    if (this.transformResult) return this.transformResult;
    const spec = bufferSpecs(doc.layers, doc).get(preview.bufferId);
    if (spec?.kind !== 'rgba') return undefined;
    if (preview.base && preview.base.length !== spec.width * spec.height * 4) return undefined;
    const { gl } = this.requireContext();
    const { pool } = state;
    // Uploads bind the active unit: keep them on unit 0, before any draw binds it.
    gl.activeTexture(gl.TEXTURE0);
    let inputs = this.transformTextures;
    if (inputs?.source !== preview.source.pixels) {
      if (inputs) pool.release(inputs.sourceTexture);
      const { pixels, width, height } = preview.source;
      inputs = {
        source: pixels,
        sourceTexture: pool.upload(pixels, width, height),
        base: inputs?.base ?? null,
        baseTexture: inputs?.baseTexture ?? null,
      };
      this.transformTextures = inputs;
      this.stats.uploadCount++;
    }
    if (inputs.base !== preview.base) {
      if (inputs.baseTexture) pool.release(inputs.baseTexture);
      inputs.base = preview.base;
      inputs.baseTexture = preview.base ? pool.upload(preview.base, spec.width, spec.height) : null;
      if (preview.base) this.stats.uploadCount++;
    }
    this.resampler ??= new Resampler(gl, pool);
    const resampled = this.resampler.resampleTexture(
      inputs.sourceTexture,
      spec.width,
      spec.height,
      preview.inverse,
      preview.method,
    );
    this.stats.drawCount++;
    let result = resampled;
    const baseTexture = inputs.baseTexture;
    if (baseTexture) {
      const layer = (id: string, buffer: string): PixelLayer => ({
        id,
        name: id,
        kind: 'pixel',
        visible: true,
        locked: false,
        opacity: 1,
        mask: null,
        clipped: false,
        blendMode: 'normal',
        buffer,
        width: spec.width,
        height: spec.height,
        offsetX: 0,
        offsetY: 0,
      });
      const merge = (id: string) =>
        id === TRANSFORM_BASE_ID ? baseTexture : id === TRANSFORM_FLOAT_ID ? resampled : undefined;
      try {
        result = state.compositor.composite(
          [layer('base', TRANSFORM_BASE_ID), layer('float', TRANSFORM_FLOAT_ID)],
          spec,
          merge,
        );
      } finally {
        pool.release(resampled);
      }
      this.stats.compositeCount++;
    }
    this.transformResult = result;
    return result;
  }

  private releaseTransformResult(): void {
    if (this.transformResult && this.state) this.state.pool.release(this.transformResult);
    this.transformResult = null;
  }

  private releaseTransformTextures(): void {
    const inputs = this.transformTextures;
    this.transformTextures = null;
    if (!inputs || !this.state) return;
    this.state.pool.release(inputs.sourceTexture);
    if (inputs.baseTexture) this.state.pool.release(inputs.baseTexture);
  }

  /**
   * Cache fragments for the per-level composite cache, one per top-level layer. A fragment covers
   * every prop of the layer object (the JSON serialisation — over-invalidating props like `name`
   * only cost a miss), the identity of the arrays behind its buffers (a replaced array is new
   * pixels) and a version of any live stroke/transform substitution of those buffers. Groups
   * collect buffer identities recursively, so nested content invalidates exactly like flat content.
   * Fragments never carry pixel data themselves, so computing them stays cheap on every drag frame.
   */
  private layerKeys(layers: readonly Layer[]): string[] {
    const appendBufferKeys = (layer: Layer, key: { value: string }): void => {
      const stroke = this.stroke;
      const transform = this.transform;
      if (layer.kind === 'pixel') {
        key.value += `~b${this.bufferToken(layer.buffer)}`;
        if (stroke?.bufferId === layer.buffer) key.value += `~s${this.strokeVersion}`;
        if (transform?.bufferId === layer.buffer) key.value += `~t${this.transformVersion}`;
      }
      if (layer.mask) {
        key.value += `~m${this.bufferToken(layer.mask.buffer)}`;
        if (stroke?.bufferId === layer.mask.buffer) key.value += `~s${this.strokeVersion}`;
        if (transform?.bufferId === layer.mask.buffer) key.value += `~t${this.transformVersion}`;
      }
      if (layer.kind === 'group') {
        for (const child of layer.children) appendBufferKeys(child, key);
      }
    };
    return layers.map((layer) => {
      const key = { value: JSON.stringify(layer) };
      appendBufferKeys(layer, key);
      return key.value;
    });
  }

  /** Identity token of the array a buffer was uploaded from (`none` when not loaded). */
  private bufferToken(id: BufferId): string {
    const source = this.buffers?.sourceOf(id);
    if (!source) return 'none';
    let token = this.bufferTokens.get(source);
    if (token === undefined) {
      token = this.nextBufferToken++;
      this.bufferTokens.set(source, token);
    }
    return String(token);
  }

  private runCompositor(
    state: GlState,
    layers: readonly Layer[],
    canvas: CanvasSize,
    lookup: (id: string) => PooledTexture | undefined,
    cache?: CompositeCacheInput,
    region?: Rect,
  ): PooledTexture {
    const textures = this.requireBuffers();
    const before = textures.uploads;
    const result = state.compositor.composite(layers, canvas, lookup, cache, region);
    // Lazy re-uploads (after a context restore) happen inside the lookup.
    this.stats.uploadCount += textures.uploads - before;
    this.stats.compositeCount++;
    return result;
  }

  private present(
    state: GlState,
    composite: PooledTexture,
    doc: Document,
    viewport: Viewport,
    docToClip: Mat3,
  ): void {
    const { gl } = this.requireContext();
    const { present } = state;
    present.use();
    gl.uniformMatrix3fv(present.uniform('u_docToClip'), false, docToClip);
    gl.uniform2f(present.uniform('u_docSize'), doc.width, doc.height);
    gl.uniform2i(present.uniform('u_docPixels'), doc.width, doc.height);
    gl.uniform1f(present.uniform('u_canvasHeight'), Math.round(viewport.canvasHeight));
    gl.uniform1f(
      present.uniform('u_checkerSize'),
      CHECKER_CELL_SCREEN_PX * viewport.devicePixelRatio,
    );
    gl.uniform3f(present.uniform('u_checkerLight'), ...grey(CHECKER_LIGHT));
    gl.uniform3f(present.uniform('u_checkerDark'), ...grey(CHECKER_DARK));
    gl.uniform1i(present.uniform('u_composite'), COMPOSITE_UNIT);
    gl.activeTexture(gl.TEXTURE0 + COMPOSITE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, composite.texture);
    gl.bindVertexArray(state.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.stats.drawCount++;
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(null);
  }

  private buildGl(caps: GlCapabilities): void {
    const { gl } = this.requireContext();
    const pool = new TexturePool(gl, caps, { forceRgba8: this.forceRgba8 });
    const compositor = new GpuCompositor(
      gl,
      pool,
      () => this.stats.drawCount++,
      (hit) => {
        if (hit) this.stats.cacheHits++;
        else this.stats.cacheMisses++;
      },
    );
    // The renderer's passes establish their own framebuffer, program, texture and fixed-function
    // state on every frame, so the hot stroke path does not need to save and restore it twice.
    const brush = new BrushEngine(gl, pool, { isolateState: false });
    const present = createProgram(gl, PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER);
    const liveAdjustmentPreview = new LiveAdjustmentPreviewPass(gl, pool, () => {
      this.stats.drawCount++;
    });
    const quad = gl.createVertexArray();
    this.state = { pool, compositor, brush, present, liveAdjustmentPreview, quad };
    if (this.buffers) {
      // Context restored: same sources, textures come back lazily.
      this.buffers.rebind(pool);
    } else {
      // Fresh attach: upload whatever document was set before (or on another canvas).
      this.buffers = new BufferTextures(pool);
      this.syncBuffers(this.doc, this.sources);
    }
    this.invalidateComposite();
  }

  /**
   * Drops the per-context GL state. `destroy` deletes the GL objects (attach/dispose); after a
   * context loss they are already gone and are only forgotten.
   */
  private releaseGl(destroy: boolean): void {
    const state = this.state;
    if (state) {
      if (destroy && this.context && !this.context.isLost()) {
        const { gl } = this.context;
        this.buffers?.dispose();
        this.buffers = null;
        state.brush.dispose();
        state.compositor.dispose();
        state.present.dispose();
        state.liveAdjustmentPreview.dispose();
        this.fillProgram?.dispose();
        this.resampler?.dispose();
        this.releaseTransformResult();
        this.releaseTransformTextures();
        gl.deleteVertexArray(state.quad);
        state.pool.dispose();
      } else {
        state.pool.invalidate();
      }
    }
    this.state = null;
    this.fillProgram = null;
    // Pooled textures are gone with the pool (deleted or lost); the preview re-uploads lazily.
    this.resampler = null;
    this.transformResult = null;
    this.transformTextures = null;
    this.composite = null;
    this.stroke = null;
    this.strokeCompositeDirty = null;
    this.frameDirty = true;
    if (destroy) {
      // The document and its CPU sources are kept, so a later attach uploads them again.
      this.context?.dispose();
      this.context = null;
    }
  }

  private requireContext(): GlContext {
    if (!this.context) throw new Error('Renderer is not attached to a canvas');
    return this.context;
  }

  private requireState(): GlState {
    const state = this.state;
    if (!state) throw new Error('Renderer has no live GL context (not attached or context lost)');
    return state;
  }

  private requireBuffers(): BufferTextures {
    this.requireState();
    const buffers = this.buffers;
    if (!buffers) throw new Error('Renderer is not attached to a canvas');
    return buffers;
  }

  /** The texture overlay passes show as the Quick Mask (the live stroke result while painting). */
  private quickMaskTexture(state: GlState): WebGLTexture | null {
    const id = this.quickMask?.id;
    if (id === undefined || !this.buffers?.has(id)) return null;
    if (this.stroke?.bufferId === id && state.brush.active)
      return state.brush.previewTexture.texture;
    return this.buffers.texture(id)?.texture ?? null;
  }

  /** Cancels the session when its buffer was replaced or dropped under it. */
  private dropStaleStroke(): void {
    const stroke = this.stroke;
    if (stroke && this.buffers?.sourceOf(stroke.bufferId) !== stroke.source) this.cancelStroke();
  }

  private invalidateComposite(): void {
    if (this.composite && this.state) this.state.pool.release(this.composite);
    this.composite = null;
    this.strokeCompositeDirty = null;
    this.frameDirty = true;
  }
}

/** Texture units of the fill pass. */
const FILL_TARGET_UNIT = 0;
const FILL_COVERAGE_UNIT = 1;

function grey(value: number): [number, number, number] {
  const c = value / 255;
  return [c, c, c];
}

function sameViewport(a: Viewport, b: Viewport): boolean {
  return (
    a.zoom === b.zoom &&
    a.panX === b.panX &&
    a.panY === b.panY &&
    a.canvasWidth === b.canvasWidth &&
    a.canvasHeight === b.canvasHeight &&
    a.devicePixelRatio === b.devicePixelRatio
  );
}
