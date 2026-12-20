// GPU compositor for the layer tree: walks siblings bottom -> top, compositing pixel layers
// with COMPOSITE_FRAGMENT_SHADER and applying adjustment layers with ADJUSTMENT_FRAGMENT_SHADER.
// Groups recurse: isolated groups are built on a transparent pooled buffer and participate as
// one source, while Pass Through groups composite their children onto the existing backdrop and
// then interpolate before/after by opacity·mask. Clipping chains are built on a transparent
// buffer with an alpha-preserving source-atop pass before participating through their base.
// Every intermediate is a document-sized RGBA16F texture acquired from the pool (premultiplied
// RGBA8 when the pool has no float render targets); textures are released as soon as the walk
// no longer needs them, so the pool — never per-frame allocation — supplies every target.
//
// Scope and errors mirror the CPU reference (src/core/compositing/reference.ts) exactly, so
// both sides agree on what a document means: hidden layers are skipped, malformed clipping
// chains throw `RangeError`, fractional offsets throw `RangeError`, and a missing buffer throws.
//
// Mask view (Alt-click on a mask thumbnail): `maskView` renders one document-sized r8 mask as
// opaque greyscale instead of the layer stack, so the canvas shows the mask alone.

import { buildCurveLut } from '../core/adjustments/curves.ts';
import type { HslRangeName, LevelsChannel } from '../core/adjustments/types.ts';
import type {
  AdjustmentLayer,
  BlendMode,
  BufferId,
  GroupLayer,
  Layer,
  PixelLayer,
  Rect,
} from '../core/document/types.ts';
import {
  createProgram,
  drawFullscreenTriangle,
  FULLSCREEN_VERTEX_SHADER,
  type Program,
} from './gl/program.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';
import type { CanvasSize } from './pixels.ts';
import {
  ADJUSTMENT_FRAGMENT_SHADER,
  ADJUSTMENT_TYPE_INDEX,
  HSL_RANGE_UNIFORM,
} from './shaders/adjustments.glsl.ts';
import { BLEND_MODE_INDEX, COMPOSITE_FRAGMENT_SHADER } from './shaders/composite.glsl.ts';

/** Looks up the GPU texture of a buffer, or undefined when it is not loaded. */
export type TextureLookup = (id: BufferId) => PooledTexture | undefined;

/**
 * Cache key input for the per-level partial-composite cache (see `composite`). The composite
 * of the layers below an edited layer is invariant while only that layer changes, so the
 * compositor keeps one document-sized texture holding the composite below the level where the
 * last change started and reuses it while the layers there stay byte-identical.
 *
 * `layerKeys[i]` must capture EVERYTHING the composite of layer `i` depends on: every prop of
 * the layer object (a JSON serialisation works), the identity of the pixel/mask arrays behind
 * its buffers (they are replaced, never mutated, so array identity is a valid version), and a
 * version of any live substitution (stroke preview, transform preview). Group keys must include
 * those identities recursively for their children. When in doubt, change the key: an
 * over-invalidating key costs a cache miss, a stale key corrupts the canvas.
 */
export interface CompositeCacheInput {
  /** Scope the entry belongs to (the document id): different scopes never share entries. */
  readonly scope: string;
  /** Content fragment per layer, same length and order as the `layers` array. */
  readonly layerKeys: readonly string[];
}

const BACKDROP_UNIT = 0;
const LAYER_UNIT = 1;
const MASK_UNIT = 2;
const CURVE_RGB_UNIT = 3;
const CURVE_R_UNIT = 4;
const CURVE_G_UNIT = 5;
const CURVE_B_UNIT = 6;
const CURVE_LUT_SIZE = 256;

/** Mask view: the r8 mask as opaque grey (premultiplied = straight at alpha 1). */
const MASK_VIEW_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D u_maskView;   // r8, document-sized

out vec4 outColor;

void main() {
  float m = texelFetch(u_maskView, ivec2(gl_FragCoord.xy), 0).r;
  outColor = vec4(m, m, m, 1.0);
}
`;

/** Exact texel copy, used when a cache hit leaves nothing to composite above the entry. */
const COPY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D u_copy;

out vec4 outColor;

void main() {
  outColor = texelFetch(u_copy, ivec2(gl_FragCoord.xy), 0);
}
`;

/** The blend functions of COMPOSITE_FRAGMENT_SHADER, spliced so the passes cannot drift apart. */
function blendFunctionsGlsl(): string {
  const start = COMPOSITE_FRAGMENT_SHADER.indexOf('float multiplyB');
  const end = COMPOSITE_FRAGMENT_SHADER.indexOf('void main');
  if (start < 0 || end < start) {
    throw new Error('composite.glsl.ts no longer exposes its blend functions to clipping');
  }
  return COMPOSITE_FRAGMENT_SHADER.slice(start, end);
}

/**
 * Alpha-preserving source-atop compositing for a clipped pixel layer:
 * `co_p = cb_p·(1 − as) + as·ab·B(cb, cs)`, with `ao = ab`. Pixels outside the base's alpha
 * footprint stay unchanged, so the clipping chain's coverage always belongs to its base.
 */
const CLIPPED_COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_backdrop;   // premultiplied chain buffer, document-sized
uniform sampler2D u_layer;      // premultiplied, layer-sized
uniform sampler2D u_mask;       // r8, document-sized (1x1 white when u_hasMask is false)
uniform bool u_hasMask;
uniform float u_opacity;
uniform ivec2 u_layerOffset;    // layer placement in document space
uniform ivec2 u_layerSize;
uniform int u_mode;             // BLEND_MODE_INDEX

out vec4 outColor;

${blendFunctionsGlsl()}

void main() {
  ivec2 docPixel = ivec2(gl_FragCoord.xy);
  vec4 backdrop = texelFetch(u_backdrop, docPixel, 0);
  ivec2 layerPixel = docPixel - u_layerOffset;
  if (any(lessThan(layerPixel, ivec2(0))) || any(greaterThanEqual(layerPixel, u_layerSize))) {
    outColor = backdrop;
    return;
  }
  vec4 source = texelFetch(u_layer, layerPixel, 0);
  float maskValue = u_hasMask ? texelFetch(u_mask, docPixel, 0).r : 1.0;
  float as = source.a * u_opacity * maskValue;
  float ab = backdrop.a;
  if (as <= 0.0 || ab <= 0.0) {
    outColor = backdrop;
    return;
  }
  vec3 cs = source.a > 0.0 ? clamp(source.rgb / source.a, 0.0, 1.0) : vec3(0.0);
  vec3 cb = clamp(backdrop.rgb / ab, 0.0, 1.0);
  vec3 blended = vec3(blendChannel(cb.r, cs.r), blendChannel(cb.g, cs.g), blendChannel(cb.b, cs.b));
  vec3 colour = backdrop.rgb * (1.0 - as) + as * ab * blended;
  outColor = vec4(colour, ab);
}
`;

/** Pass Through participation: interpolate every premultiplied channel by opacity·mask. */
const PASS_THROUGH_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D u_before;
uniform sampler2D u_after;
uniform sampler2D u_mask;       // r8, document-sized (1x1 white when u_hasMask is false)
uniform bool u_hasMask;
uniform float u_opacity;

out vec4 outColor;

void main() {
  ivec2 docPixel = ivec2(gl_FragCoord.xy);
  vec4 before = texelFetch(u_before, docPixel, 0);
  vec4 after = texelFetch(u_after, docPixel, 0);
  float maskValue = u_hasMask ? texelFetch(u_mask, docPixel, 0).r : 1.0;
  outColor = mix(before, after, u_opacity * maskValue);
}
`;

/** One cached partial composite: the layers below `level` (array indices), keyed by content. */
interface CacheEntry {
  /** Scope + canvas size the entry was composited under. */
  readonly seed: string;
  /** Number of leading layers the texture covers (composite of layers[0..level-1]). */
  readonly level: number;
  /** The layer fragments the entry was composited from (first `level` fragments). */
  readonly keys: readonly string[];
  readonly texture: PooledTexture;
}

export class GpuCompositor {
  private readonly program: Program;
  private readonly clippedProgram: Program;
  private readonly passThroughProgram: Program;
  private readonly adjustmentProgram: Program;
  private readonly maskViewProgram: Program;
  private readonly copyProgram: Program;
  /** 1×1 white mask bound when a layer has no (enabled) mask, so every sampler is valid. */
  private readonly noMask: PooledTexture;
  /** Identity 256×1 r8 LUT bound for non-Curves adjustments, so every LUT sampler is valid. */
  private readonly identityCurveLut: PooledTexture;
  /**
   * The one cached partial composite (memory cap: a single document-sized texture). Returned
   * to the pool when it is replaced, when a miss cannot refresh it, or on `dispose()`.
   */
  private cacheEntry: CacheEntry | null = null;
  /** The layer fragments of the most recent cached composite, for divergence detection. */
  private lastKeys: { seed: string; keys: readonly string[] } | null = null;
  /** Program/viewport state within one compositing walk; outside GL work may change both. */
  private activeProgram: Program | null = null;
  private drawSurfaceKey: string | null = null;
  /** Uniform values are program state in GL; repeated layers often leave many of them unchanged. */
  private readonly uniformValues = new WeakMap<Program, Map<string, number | string>>();

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
    /** Called once per draw call issued (instrumentation). */
    private readonly onDraw: () => void = () => undefined,
    /** Called with true/false for each cache hit/miss of a cached composite (instrumentation). */
    private readonly onCache: (hit: boolean) => void = () => undefined,
  ) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX_SHADER, COMPOSITE_FRAGMENT_SHADER);
    this.clippedProgram = createProgram(
      gl,
      FULLSCREEN_VERTEX_SHADER,
      CLIPPED_COMPOSITE_FRAGMENT_SHADER,
    );
    this.passThroughProgram = createProgram(
      gl,
      FULLSCREEN_VERTEX_SHADER,
      PASS_THROUGH_FRAGMENT_SHADER,
    );
    this.adjustmentProgram = createProgram(
      gl,
      FULLSCREEN_VERTEX_SHADER,
      ADJUSTMENT_FRAGMENT_SHADER,
    );
    gl.activeTexture(gl.TEXTURE0);
    this.noMask = pool.uploadMask(new Uint8Array([255]), 1, 1);
    this.identityCurveLut = pool.uploadMask(
      Uint8Array.from({ length: CURVE_LUT_SIZE }, (_, index) => index),
      CURVE_LUT_SIZE,
      1,
    );
    this.program.use();
    gl.uniform1i(this.program.uniform('u_backdrop'), BACKDROP_UNIT);
    gl.uniform1i(this.program.uniform('u_layer'), LAYER_UNIT);
    gl.uniform1i(this.program.uniform('u_mask'), MASK_UNIT);
    this.clippedProgram.use();
    gl.uniform1i(this.clippedProgram.uniform('u_backdrop'), BACKDROP_UNIT);
    gl.uniform1i(this.clippedProgram.uniform('u_layer'), LAYER_UNIT);
    gl.uniform1i(this.clippedProgram.uniform('u_mask'), MASK_UNIT);
    this.passThroughProgram.use();
    gl.uniform1i(this.passThroughProgram.uniform('u_before'), BACKDROP_UNIT);
    gl.uniform1i(this.passThroughProgram.uniform('u_after'), LAYER_UNIT);
    gl.uniform1i(this.passThroughProgram.uniform('u_mask'), MASK_UNIT);
    this.adjustmentProgram.use();
    gl.uniform1i(this.adjustmentProgram.uniform('u_backdrop'), BACKDROP_UNIT);
    gl.uniform1i(this.adjustmentProgram.uniform('u_mask'), MASK_UNIT);
    gl.uniform1i(this.adjustmentProgram.uniform('u_curveRgb'), CURVE_RGB_UNIT);
    gl.uniform1i(this.adjustmentProgram.uniform('u_curveR'), CURVE_R_UNIT);
    gl.uniform1i(this.adjustmentProgram.uniform('u_curveG'), CURVE_G_UNIT);
    gl.uniform1i(this.adjustmentProgram.uniform('u_curveB'), CURVE_B_UNIT);
    this.maskViewProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, MASK_VIEW_FRAGMENT_SHADER);
    this.maskViewProgram.use();
    gl.uniform1i(this.maskViewProgram.uniform('u_maskView'), MASK_UNIT);
    this.copyProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, COPY_FRAGMENT_SHADER);
    this.copyProgram.use();
    gl.uniform1i(this.copyProgram.uniform('u_copy'), BACKDROP_UNIT);
    gl.useProgram(null);
  }

  /**
   * Renders `mask` (a `canvas`-sized r8 texture) as opaque greyscale into a new document-sized
   * target, in place of the composite (mask view). The caller owns and releases the result.
   */
  maskView(mask: PooledTexture, canvas: CanvasSize): PooledTexture {
    if (mask.width !== canvas.width || mask.height !== canvas.height) {
      throw new RangeError(`Mask must be ${canvas.width}×${canvas.height}`);
    }
    const { gl } = this;
    const target = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      this.maskViewProgram.use();
      bindTexture(gl, MASK_UNIT, mask);
      drawFullscreenTriangle(gl);
      this.onDraw();
    } finally {
      gl.activeTexture(gl.TEXTURE0 + MASK_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.useProgram(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    return target;
  }

  /**
   * Composites `layers` (index 0 = bottom) onto a transparent `canvas`-sized backdrop and
   * returns the premultiplied result. The caller owns the texture and must release it to the
   * pool. All validation and texture resolution happens before the first GPU draw.
   *
   * With `cache` the compositor keeps one document-sized texture holding the composite below
   * the level where the last change started: while the leading layer fragments stay identical
   * the walk starts from that texture instead of the bottom, so a live drag on one layer
   * re-composites only that layer upward. Cache levels are atomic participant boundaries: a
   * clipping chain is never split between its base and clipped members. The result is
   * byte-identical either way — a hit only skips recomputing what the exact same operations
   * produced before. Calls without `cache` (merge/flatten, transform merges) neither use nor
   * disturb the cache.
   *
   * With `region` only that document rectangle is rasterized. Because every compositing operation
   * is pixel-local, those texels are identical to a full composite; texels outside it in the
   * returned texture are undefined. Region draws are for dirty-rect patching and never touch the
   * full-composite cache.
   */
  composite(
    layers: readonly Layer[],
    canvas: CanvasSize,
    textureFor: TextureLookup,
    cache?: CompositeCacheInput,
    region?: Rect,
  ): PooledTexture {
    const steps = this.plan(layers, canvas, textureFor);
    const drawCanvas = compositeCanvas(canvas, region);
    // Region draws exist to patch one dirty document rectangle. Their intermediate textures are
    // valid only inside that rectangle, so they must never populate or consult the full-cache.
    if (region || !cache || cache.layerKeys.length !== layers.length) {
      return this.draw(steps, drawCanvas, null);
    }

    const keys = cache.layerKeys;
    const seed = `${cache.scope}:${canvas.width}x${canvas.height}`;

    // Hit: every layer below the entry level is unchanged, so its texture is the composite of
    // exactly those layers and the walk can resume there.
    const entry = this.cacheEntry;
    const hit =
      entry !== null &&
      entry.seed === seed &&
      entry.level <= keys.length &&
      entry.keys.every((key, index) => key === keys[index]);
    this.onCache(hit);
    if (hit && entry) {
      this.rememberKeys(seed, keys);
      return this.draw(steps, drawCanvas, { texture: entry.texture, level: entry.level });
    }

    // Miss. The first index whose fragment differs from the previous composite is where the
    // change started, rounded down when it lands inside one atomic clipping chain. Everything
    // below that boundary is invariant, and a live drag keeps editing the same layer, so that
    // is the level worth caching.
    const divergence = this.cacheBoundary(steps, this.divergence(seed, keys));
    this.rememberKeys(seed, keys);
    if (divergence > 0 && divergence < keys.length) {
      const prefix = this.draw(
        steps.filter((step) => step.endIndex <= divergence),
        drawCanvas,
        null,
      );
      this.releaseCacheEntry();
      this.cacheEntry = {
        seed,
        level: divergence,
        keys: keys.slice(0, divergence),
        texture: prefix,
      };
      return this.draw(steps, drawCanvas, { texture: prefix, level: divergence });
    }

    // Nothing worth caching (first composite, or the change starts at the bottom layer): the
    // stale entry can never hit again for this content, so its memory goes back to the pool.
    this.releaseCacheEntry();
    return this.draw(steps, drawCanvas, null);
  }

  /**
   * Runs the compositing walk over `steps`, starting from a transparent backdrop or — with
   * `start` — from a borrowed texture already holding the composite of the layers below
   * `start.level` (those steps are skipped). The borrowed texture is only read, never written
   * or released; the returned texture is always owned by the caller.
   */
  private draw(
    steps: readonly Step[],
    canvas: CanvasSize,
    start: { texture: PooledTexture; level: number } | null,
  ): PooledTexture {
    const active = start ? steps.filter((step) => step.endIndex > start.level) : steps;
    // Other renderer work runs between compositing walks, so only state inside this walk can be
    // deduplicated. The first pass of each walk therefore still establishes every required state.
    this.activeProgram = null;
    this.drawSurfaceKey = null;
    try {
      return this.compositeSteps(active, canvas, start?.texture ?? null);
    } finally {
      this.unbindDrawState();
    }
  }

  /**
   * Composites executable participants onto `start` without ever modifying it. Every step
   * returns a newly acquired texture; the previous owned backdrop is released immediately, so
   * the pool reuses the same small set of targets even though this is written as a value pipeline.
   */
  private compositeSteps(
    steps: readonly Step[],
    canvas: CanvasSize,
    start: PooledTexture | null,
  ): PooledTexture {
    let borrowed = start !== null;
    let backdrop = start ?? this.transparentTexture(canvas);
    try {
      for (const step of steps) {
        const next = this.applyStep(step, backdrop, canvas);
        if (!next) continue;
        if (!borrowed) this.pool.release(backdrop);
        backdrop = next;
        borrowed = false;
      }
      // The caller always owns the result. When every visible participant was a no-op above a
      // borrowed cache texture, copy it once instead of handing out the cache texture itself.
      if (borrowed) return this.copyTexture(backdrop, canvas);
      return backdrop;
    } catch (error) {
      if (!borrowed) this.pool.release(backdrop);
      throw error;
    }
  }

  /** Applies one participant, or returns null when it is mathematically transparent. */
  private applyStep(step: Step, backdrop: PooledTexture, canvas: CanvasSize): PooledTexture | null {
    if (step.kind === 'pixel') {
      const { layer } = step;
      if (layer.opacity <= 0 || outsideCanvas(layer, canvas)) return null;
      return this.drawCompositePass({
        backdrop,
        source: step.pixels,
        mask: step.mask,
        opacity: layer.opacity,
        offsetX: layer.offsetX,
        offsetY: layer.offsetY,
        sourceWidth: layer.width,
        sourceHeight: layer.height,
        blendMode: layer.blendMode,
        canvas,
        clipped: false,
      });
    }
    if (step.kind === 'adjustment') {
      if (step.layer.opacity <= 0) return null;
      return this.drawAdjustmentPass(step, backdrop, canvas);
    }
    if (step.kind === 'group') {
      return this.applyGroupStep(step, backdrop, canvas);
    }
    return this.applyClippingStep(step, backdrop, canvas);
  }

  /** Applies an isolated or Pass Through group. */
  private applyGroupStep(
    step: GroupStep,
    backdrop: PooledTexture,
    canvas: CanvasSize,
  ): PooledTexture | null {
    const { layer } = step;
    if (layer.opacity <= 0) return null;

    if (layer.blendMode === 'pass-through') {
      // At full strength without a mask the participation lerp is the identity. Skipping it is
      // not an approximation: it preserves the exact operation sequence of the ungrouped stack.
      if (!step.mask && layer.opacity === 1) {
        return this.compositeSteps(step.children, canvas, backdrop);
      }
      const before = this.copyTexture(backdrop, canvas);
      let after: PooledTexture | null = null;
      try {
        after = this.compositeSteps(step.children, canvas, backdrop);
        return this.drawPassThroughPass(before, after, step.mask, layer.opacity, canvas);
      } finally {
        this.pool.release(before);
        if (after) this.pool.release(after);
      }
    }

    if (step.children.length === 0) return null;
    const isolated = this.compositeSteps(step.children, canvas, null);
    try {
      return this.drawCompositePass({
        backdrop,
        source: isolated,
        mask: step.mask,
        opacity: layer.opacity,
        offsetX: 0,
        offsetY: 0,
        sourceWidth: canvas.width,
        sourceHeight: canvas.height,
        blendMode: layer.blendMode,
        canvas,
        clipped: false,
      });
    } finally {
      this.pool.release(isolated);
    }
  }

  /** Builds one clipping chain on transparent, then participates once through its base. */
  private applyClippingStep(
    step: ClippingStep,
    backdrop: PooledTexture,
    canvas: CanvasSize,
  ): PooledTexture | null {
    if (step.opacity <= 0) return null;
    let chain = this.compositeSteps([step.shape], canvas, null);
    try {
      for (const clipped of step.clipped) {
        const next = this.applyClippedStep(clipped, chain, canvas);
        if (!next) continue;
        this.pool.release(chain);
        chain = next;
      }
      return this.drawCompositePass({
        backdrop,
        source: chain,
        mask: null,
        opacity: step.opacity,
        offsetX: 0,
        offsetY: 0,
        sourceWidth: canvas.width,
        sourceHeight: canvas.height,
        blendMode: step.blendMode,
        canvas,
        clipped: false,
      });
    } finally {
      this.pool.release(chain);
    }
  }

  /** Applies one visible clipped member inside its chain buffer. */
  private applyClippedStep(
    step: PixelStep | AdjustmentStep,
    chain: PooledTexture,
    canvas: CanvasSize,
  ): PooledTexture | null {
    if (step.kind === 'adjustment') {
      if (step.layer.opacity <= 0) return null;
      return this.drawAdjustmentPass(step, chain, canvas);
    }
    const { layer } = step;
    if (layer.opacity <= 0 || outsideCanvas(layer, canvas)) return null;
    return this.drawCompositePass({
      backdrop: chain,
      source: step.pixels,
      mask: step.mask,
      opacity: layer.opacity,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      sourceWidth: layer.width,
      sourceHeight: layer.height,
      blendMode: layer.blendMode,
      canvas,
      clipped: true,
    });
  }

  /** Binds `target` and establishes the viewport/scissor/blend state once per distinct surface. */
  private prepareTarget(target: PooledTexture, canvas: CanvasSize): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    const region = (canvas as CompositeCanvas).region;
    const key = region
      ? `${canvas.width}x${canvas.height}:${region.x},${region.y},${region.width},${region.height}`
      : `${canvas.width}x${canvas.height}`;
    if (this.drawSurfaceKey === key) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    applyScissor(gl, canvas);
    gl.disable(gl.BLEND);
    this.drawSurfaceKey = key;
  }

  /** Switches programs only when the walk actually changes shader. */
  private useProgram(program: Program): void {
    if (this.activeProgram === program) return;
    program.use();
    this.activeProgram = program;
  }

  /** Sets a scalar uniform when its program-local value differs. */
  private uniform1i(program: Program, name: string, value: number): void {
    const location = program.uniform(name);
    if (!location) return;
    const key = `${name}:i`;
    const values = this.valuesForUniformCache(program);
    if (values.get(key) === value) return;
    this.gl.uniform1i(location, value);
    values.set(key, value);
  }

  /** Sets a float uniform when its program-local value differs. */
  private uniform1f(program: Program, name: string, value: number): void {
    const location = program.uniform(name);
    if (!location) return;
    const key = `${name}:f`;
    const values = this.valuesForUniformCache(program);
    if (values.get(key) === value) return;
    this.gl.uniform1f(location, value);
    values.set(key, value);
  }

  /** Sets an integer pair uniform when its program-local value differs. */
  private uniform2i(program: Program, name: string, x: number, y: number): void {
    const location = program.uniform(name);
    if (!location) return;
    const key = `${name}:2i`;
    const value = `${x},${y}`;
    const values = this.valuesForUniformCache(program);
    if (values.get(key) === value) return;
    this.gl.uniform2i(location, x, y);
    values.set(key, value);
  }

  private valuesForUniformCache(program: Program): Map<string, number | string> {
    let values = this.uniformValues.get(program);
    if (!values) {
      values = new Map();
      this.uniformValues.set(program, values);
    }
    return values;
  }

  /** A freshly cleared transparent canvas-sized target. */
  private transparentTexture(canvas: CanvasSize): PooledTexture {
    const { gl } = this;
    const texture = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    this.prepareTarget(texture, canvas);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return texture;
  }

  /** Copies `source` into a new pooled target. The caller owns the copy. */
  private copyTexture(source: PooledTexture, canvas: CanvasSize): PooledTexture {
    const { gl } = this;
    const copy = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    try {
      this.prepareTarget(copy, canvas);
      this.useProgram(this.copyProgram);
      bindTexture(gl, BACKDROP_UNIT, source);
      drawFullscreenTriangle(gl);
      this.onDraw();
      return copy;
    } catch (error) {
      this.pool.release(copy);
      throw error;
    }
  }

  /** Draws one pixel-layer-style participation pass into a new pooled target. */
  private drawCompositePass(input: {
    backdrop: PooledTexture;
    source: PooledTexture;
    mask: PooledTexture | null;
    opacity: number;
    offsetX: number;
    offsetY: number;
    sourceWidth: number;
    sourceHeight: number;
    blendMode: BlendMode;
    canvas: CanvasSize;
    clipped: boolean;
  }): PooledTexture {
    const { gl } = this;
    const { canvas } = input;
    const target = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    try {
      this.prepareTarget(target, canvas);
      const program = input.clipped ? this.clippedProgram : this.program;
      this.useProgram(program);
      bindTexture(gl, BACKDROP_UNIT, input.backdrop);
      bindTexture(gl, LAYER_UNIT, input.source);
      bindTexture(gl, MASK_UNIT, input.mask ?? this.noMask);
      this.uniform1i(program, 'u_hasMask', input.mask ? 1 : 0);
      this.uniform1f(program, 'u_opacity', input.opacity);
      this.uniform2i(program, 'u_layerOffset', input.offsetX, input.offsetY);
      this.uniform2i(program, 'u_layerSize', input.sourceWidth, input.sourceHeight);
      this.uniform1i(program, 'u_mode', BLEND_MODE_INDEX[input.blendMode]);
      drawFullscreenTriangle(gl);
      this.onDraw();
      return target;
    } catch (error) {
      this.pool.release(target);
      throw error;
    }
  }

  /** Draws one adjustment pass into a new pooled target. */
  private drawAdjustmentPass(
    step: AdjustmentStep,
    backdrop: PooledTexture,
    canvas: CanvasSize,
  ): PooledTexture {
    const { gl } = this;
    const target = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    let luts: CurveLutTextures | null = null;
    try {
      if (step.curveLuts) luts = this.uploadCurveLuts(step.curveLuts);
      this.prepareTarget(target, canvas);
      this.useProgram(this.adjustmentProgram);
      bindTexture(gl, BACKDROP_UNIT, backdrop);
      bindTexture(gl, MASK_UNIT, step.mask ?? this.noMask);
      bindTexture(gl, CURVE_RGB_UNIT, luts?.rgb ?? this.identityCurveLut);
      bindTexture(gl, CURVE_R_UNIT, luts?.r ?? this.identityCurveLut);
      bindTexture(gl, CURVE_G_UNIT, luts?.g ?? this.identityCurveLut);
      bindTexture(gl, CURVE_B_UNIT, luts?.b ?? this.identityCurveLut);
      this.uniform1i(this.adjustmentProgram, 'u_hasMask', step.mask ? 1 : 0);
      this.uniform1f(this.adjustmentProgram, 'u_opacity', step.layer.opacity);
      this.uniform1i(this.adjustmentProgram, 'u_mode', BLEND_MODE_INDEX[step.layer.blendMode]);
      this.setAdjustmentUniforms(step.layer);
      drawFullscreenTriangle(gl);
      this.onDraw();
      return target;
    } catch (error) {
      this.pool.release(target);
      throw error;
    } finally {
      if (luts) releaseCurveLuts(this.pool, luts);
    }
  }

  /** Draws the Pass Through before/after interpolation into a new pooled target. */
  private drawPassThroughPass(
    before: PooledTexture,
    after: PooledTexture,
    mask: PooledTexture | null,
    opacity: number,
    canvas: CanvasSize,
  ): PooledTexture {
    const { gl } = this;
    const target = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    try {
      this.prepareTarget(target, canvas);
      this.useProgram(this.passThroughProgram);
      bindTexture(gl, BACKDROP_UNIT, before);
      bindTexture(gl, LAYER_UNIT, after);
      bindTexture(gl, MASK_UNIT, mask ?? this.noMask);
      this.uniform1i(this.passThroughProgram, 'u_hasMask', mask ? 1 : 0);
      this.uniform1f(this.passThroughProgram, 'u_opacity', opacity);
      drawFullscreenTriangle(gl);
      this.onDraw();
      return target;
    } catch (error) {
      this.pool.release(target);
      throw error;
    }
  }

  /** Leaves no texture, program or framebuffer from the compositing walk bound. */
  private unbindDrawState(): void {
    const { gl } = this;
    for (const unit of [
      BACKDROP_UNIT,
      LAYER_UNIT,
      MASK_UNIT,
      CURVE_RGB_UNIT,
      CURVE_R_UNIT,
      CURVE_G_UNIT,
      CURVE_B_UNIT,
    ]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    this.activeProgram = null;
    this.drawSurfaceKey = null;
  }

  /** The first index whose fragment differs from the previous composite, or -1 if unknown. */
  private divergence(seed: string, keys: readonly string[]): number {
    const last = this.lastKeys;
    if (!last || last.seed !== seed) return -1;
    const shared = Math.min(last.keys.length, keys.length);
    let index = 0;
    while (index < shared && last.keys[index] === keys[index]) index++;
    return index;
  }

  /** Rounds a key divergence inside one clipping chain down to the chain's first key. */
  private cacheBoundary(steps: readonly Step[], divergence: number): number {
    for (const step of steps) {
      if (divergence > step.index && divergence < step.endIndex) return step.index;
    }
    return divergence;
  }

  private rememberKeys(seed: string, keys: readonly string[]): void {
    this.lastKeys = { seed, keys: [...keys] };
  }

  private releaseCacheEntry(): void {
    if (this.cacheEntry) this.pool.release(this.cacheEntry.texture);
    this.cacheEntry = null;
  }

  dispose(): void {
    this.releaseCacheEntry();
    this.program.dispose();
    this.clippedProgram.dispose();
    this.passThroughProgram.dispose();
    this.adjustmentProgram.dispose();
    this.maskViewProgram.dispose();
    this.copyProgram.dispose();
    this.pool.release(this.noMask);
    this.pool.release(this.identityCurveLut);
  }

  /** Uploads one set of exact 256-entry Curves LUT bytes as four 256×1 r8 textures. */
  private uploadCurveLuts(luts: CurveLutData): CurveLutTextures {
    const uploaded: PooledTexture[] = [];
    const upload = (bytes: Uint8Array): PooledTexture => {
      const texture = this.pool.uploadMask(bytes, CURVE_LUT_SIZE, 1);
      uploaded.push(texture);
      return texture;
    };
    try {
      return {
        rgb: upload(luts.rgb),
        r: upload(luts.r),
        g: upload(luts.g),
        b: upload(luts.b),
      };
    } catch (error) {
      for (const texture of uploaded) this.pool.release(texture);
      throw error;
    }
  }

  /** Sets the numeric uniforms of one adjustment layer (Curves textures are bound by the draw). */
  private setAdjustmentUniforms(layer: AdjustmentLayer): void {
    const { gl } = this;
    const program = this.adjustmentProgram;
    const adjustment = layer.adjustment;
    gl.uniform1i(program.uniform('u_adjustmentType'), ADJUSTMENT_TYPE_INDEX[adjustment.type]);
    switch (adjustment.type) {
      case 'hsl': {
        const params = adjustment.params;
        gl.uniform3f(
          program.uniform('u_hslMaster'),
          params.master.hue,
          params.master.saturation,
          params.master.lightness,
        );
        for (const name of Object.keys(HSL_RANGE_UNIFORM) as HslRangeName[]) {
          const range = params.ranges[name];
          gl.uniform3f(
            program.uniform(HSL_RANGE_UNIFORM[name]),
            range.hue,
            range.saturation,
            range.lightness,
          );
        }
        break;
      }
      case 'curves':
        break;
      case 'levels': {
        const params = adjustment.params;
        const setChannel = (input: string, output: string, channel: LevelsChannel): void => {
          gl.uniform4f(program.uniform(input), channel.inBlack, channel.inWhite, channel.gamma, 0);
          gl.uniform2f(program.uniform(output), channel.outBlack, channel.outWhite);
        };
        setChannel('u_levelsRgbIn', 'u_levelsRgbOut', params.rgb);
        setChannel('u_levelsRIn', 'u_levelsROut', params.r);
        setChannel('u_levelsGIn', 'u_levelsGOut', params.g);
        setChannel('u_levelsBIn', 'u_levelsBOut', params.b);
        break;
      }
      case 'exposure':
        gl.uniform3f(
          program.uniform('u_exposure'),
          adjustment.params.exposure,
          adjustment.params.offset,
          adjustment.params.gamma,
        );
        break;
    }
  }

  /** Validates the stack like the CPU reference and resolves every texture a draw needs. */
  private plan(layers: readonly Layer[], canvas: CanvasSize, textureFor: TextureLookup): Step[] {
    return this.planStack(layers, canvas, textureFor);
  }

  /**
   * Plans one sibling list, consuming each clipping chain with its nearest unclipped sibling
   * below. Hidden layers resolve nothing; a visible clipped layer without a base is invalid.
   */
  private planStack(
    layers: readonly Layer[],
    canvas: CanvasSize,
    textureFor: TextureLookup,
  ): Step[] {
    const steps: Step[] = [];
    let index = 0;
    while (index < layers.length) {
      const layer = layers[index]!;
      if (layer.clipped) {
        if (!layer.visible) {
          index++;
          continue;
        }
        throw new RangeError(`Clipped layer ${layer.id} has no unclipped sibling below it`);
      }

      const clipped: { layer: Layer; index: number }[] = [];
      let next = index + 1;
      while (next < layers.length && layers[next]!.clipped) {
        clipped.push({ layer: layers[next]!, index: next });
        next++;
      }

      if (clipped.length > 0) {
        // A hidden base hides its whole chain, including validation of its content.
        if (layer.visible) {
          steps.push(this.planClippingStep(index, next, layer, clipped, canvas, textureFor));
        }
      } else if (layer.visible) {
        steps.push(this.planParticipantStep(index, index + 1, layer, canvas, textureFor));
      }
      index = next;
    }
    return steps;
  }

  /** Plans one clipping chain. The shape base is forced to Normal/opacity 1 exactly as the CPU oracle. */
  private planClippingStep(
    index: number,
    endIndex: number,
    base: Layer,
    clipped: readonly { layer: Layer; index: number }[],
    canvas: CanvasSize,
    textureFor: TextureLookup,
  ): ClippingStep {
    const shape = this.planParticipantStep(
      index,
      index + 1,
      clippingBaseForShape(base),
      canvas,
      textureFor,
    );
    const members: (PixelStep | AdjustmentStep)[] = [];
    for (const entry of clipped) {
      const layer = entry.layer;
      if (!layer.visible) continue;
      if (layer.kind === 'group') {
        throw new RangeError(`Group ${layer.id} cannot be a clipped layer`);
      }
      members.push(
        this.planParticipantStep(entry.index, entry.index + 1, layer, canvas, textureFor) as
          PixelStep | AdjustmentStep,
      );
    }
    return {
      kind: 'clipping',
      index,
      endIndex,
      shape,
      clipped: members,
      blendMode: clippingChainBlendMode(base),
      opacity: base.opacity,
    };
  }

  /** Resolves one visible non-chain participant. Invisible content never reaches this method. */
  private planParticipantStep(
    index: number,
    endIndex: number,
    layer: Layer,
    canvas: CanvasSize,
    textureFor: TextureLookup,
  ): ParticipantStep {
    if (layer.kind === 'group') {
      const mask = this.planMask(layer, canvas, textureFor);
      return {
        kind: 'group',
        index,
        endIndex,
        layer,
        mask,
        children: this.planStack(layer.children, canvas, textureFor),
      };
    }

    if (layer.kind === 'adjustment') {
      const mask = this.planMask(layer, canvas, textureFor);
      let curveLuts: CurveLutData | null = null;
      if (layer.adjustment.type === 'curves') {
        const params = layer.adjustment.params;
        curveLuts = {
          rgb: buildCurveLut(params.rgb),
          r: buildCurveLut(params.r),
          g: buildCurveLut(params.g),
          b: buildCurveLut(params.b),
        };
      }
      return { kind: 'adjustment', index, endIndex, layer, mask, curveLuts };
    }

    if (!Number.isInteger(layer.offsetX) || !Number.isInteger(layer.offsetY)) {
      throw new RangeError(
        `Layer ${layer.id} has a fractional offset; only integers are supported`,
      );
    }
    const pixels = requireTexture(textureFor, layer.buffer, layer.id);
    const mask = this.planMask(layer, canvas, textureFor);
    return { kind: 'pixel', index, endIndex, layer, pixels, mask };
  }

  /** Resolves an enabled layer mask and validates its document size. */
  private planMask(
    layer: Layer,
    canvas: CanvasSize,
    textureFor: TextureLookup,
  ): PooledTexture | null {
    const mask =
      layer.mask && layer.mask.enabled
        ? requireTexture(textureFor, layer.mask.buffer, layer.id)
        : null;
    if (mask && (mask.width !== canvas.width || mask.height !== canvas.height)) {
      throw new RangeError(`Mask of layer ${layer.id} must be ${canvas.width}×${canvas.height}`);
    }
    return mask;
  }
}

interface StepBase {
  /** Index of the first layer in the composited array (cache levels count in array indices). */
  readonly index: number;
  /** Exclusive end of the contiguous top-level key span this executable participant covers. */
  readonly endIndex: number;
}

interface PixelStep extends StepBase {
  readonly kind: 'pixel';
  readonly layer: PixelLayer;
  readonly pixels: PooledTexture;
  readonly mask: PooledTexture | null;
}

interface AdjustmentStep extends StepBase {
  readonly kind: 'adjustment';
  readonly layer: AdjustmentLayer;
  readonly mask: PooledTexture | null;
  readonly curveLuts: CurveLutData | null;
}

interface GroupStep extends StepBase {
  readonly kind: 'group';
  readonly layer: GroupLayer;
  readonly mask: PooledTexture | null;
  readonly children: Step[];
}

type ParticipantStep = PixelStep | AdjustmentStep | GroupStep;

interface ClippingStep extends StepBase {
  readonly kind: 'clipping';
  /** The base participant forced to Normal/opacity 1 for the chain buffer. */
  readonly shape: ParticipantStep;
  readonly clipped: readonly (PixelStep | AdjustmentStep)[];
  /** Final participation mode and opacity of the completed chain (the base's own values). */
  readonly blendMode: BlendMode;
  readonly opacity: number;
}

type Step = ParticipantStep | ClippingStep;

interface CurveLutData {
  rgb: Uint8Array;
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
}

interface CurveLutTextures {
  rgb: PooledTexture;
  r: PooledTexture;
  g: PooledTexture;
  b: PooledTexture;
}

function releaseCurveLuts(pool: TexturePool, luts: CurveLutTextures): void {
  pool.release(luts.rgb);
  pool.release(luts.r);
  pool.release(luts.g);
  pool.release(luts.b);
}

/**
 * Step 1 of the clipping-chain rule: the base is composited with Normal blend and opacity 1,
 * but with its own mask. For a group base the internal structure is preserved; Pass Through
 * stays Pass Through because that is the group's composition mode, not a blend function.
 */
function clippingBaseForShape(base: Layer): Layer {
  if (base.kind === 'group') {
    const blendMode: GroupLayer['blendMode'] =
      base.blendMode === 'pass-through' ? 'pass-through' : 'normal';
    return { ...base, opacity: 1, blendMode };
  }
  return { ...base, opacity: 1, blendMode: 'normal' };
}

/**
 * The final participation mode of a clipping chain. Pass Through has no blend function, so a
 * Pass Through group base participates as Normal once its chain has been isolated.
 */
function clippingChainBlendMode(base: Layer): BlendMode {
  if (base.kind === 'group') {
    return base.blendMode === 'pass-through' ? 'normal' : base.blendMode;
  }
  return base.blendMode;
}

function outsideCanvas(layer: PixelLayer, canvas: CanvasSize): boolean {
  return (
    layer.offsetX >= canvas.width ||
    layer.offsetY >= canvas.height ||
    layer.offsetX + layer.width <= 0 ||
    layer.offsetY + layer.height <= 0
  );
}

function requireTexture(textureFor: TextureLookup, id: BufferId, layerId: string): PooledTexture {
  const texture = textureFor(id);
  if (!texture) throw new Error(`Buffer ${id} of layer ${layerId} is missing`);
  return texture;
}

interface CompositeCanvas extends CanvasSize {
  /** Dirty document rectangle being recomputed, or null for a full composite. */
  readonly region: Rect | null;
}

/** The draw context of one composite: full-canvas, or clipped to one dirty document rectangle. */
function compositeCanvas(canvas: CanvasSize, region?: Rect): CompositeCanvas {
  if (!region) return { ...canvas, region: null };
  const valid =
    [region.x, region.y, region.width, region.height].every(Number.isInteger) &&
    region.x >= 0 &&
    region.y >= 0 &&
    region.width >= 1 &&
    region.height >= 1 &&
    region.x + region.width <= canvas.width &&
    region.y + region.height <= canvas.height;
  if (!valid) {
    throw new RangeError(
      `Composite region ${JSON.stringify(region)} is outside the ${canvas.width}x${canvas.height} canvas.`,
    );
  }
  return { ...canvas, region };
}

/** Restricts rasterization to the composite's dirty rectangle (full canvas when there is none). */
function applyScissor(gl: WebGL2RenderingContext, canvas: CanvasSize): void {
  const region = (canvas as CompositeCanvas).region;
  if (!region) {
    gl.disable(gl.SCISSOR_TEST);
    return;
  }
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(region.x, region.y, region.width, region.height);
}

function bindTexture(gl: WebGL2RenderingContext, unit: number, texture: PooledTexture): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture.texture);
}
