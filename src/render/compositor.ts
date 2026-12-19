// GPU compositor for flat layer stacks: walks the layers bottom -> top and composites each
// visible pixel layer onto the running backdrop with COMPOSITE_FRAGMENT_SHADER, ping-ponging
// between two document-sized RGBA16F targets (premultiplied RGBA8 when the pool has no float
// render targets).
//
// Scope and errors mirror the CPU reference (src/core/compositing/reference.ts) exactly, so
// both sides agree on what a document means: hidden layers are skipped, groups, adjustment
// layers and clipped layers throw `NotYetSupportedError`, fractional offsets throw
// `RangeError`, and a missing buffer throws.
//
// Mask view (Alt-click on a mask thumbnail): `maskView` renders one document-sized r8 mask as
// opaque greyscale instead of the layer stack, so the canvas shows the mask alone.

import { NotYetSupportedError } from '../core/compositing/reference.ts';
import type { BufferId, Layer, PixelLayer } from '../core/document/types.ts';
import {
  createProgram,
  drawFullscreenTriangle,
  FULLSCREEN_VERTEX_SHADER,
  type Program,
} from './gl/program.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';
import type { CanvasSize } from './pixels.ts';
import { BLEND_MODE_INDEX, COMPOSITE_FRAGMENT_SHADER } from './shaders/composite.glsl.ts';

/** Looks up the GPU texture of a buffer, or undefined when it is not loaded. */
export type TextureLookup = (id: BufferId) => PooledTexture | undefined;

const BACKDROP_UNIT = 0;
const LAYER_UNIT = 1;
const MASK_UNIT = 2;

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

export class GpuCompositor {
  private readonly program: Program;
  private readonly maskViewProgram: Program;
  /** 1×1 white mask bound when a layer has no (enabled) mask, so every sampler is valid. */
  private readonly noMask: PooledTexture;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
    /** Called once per draw call issued (instrumentation). */
    private readonly onDraw: () => void = () => undefined,
  ) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX_SHADER, COMPOSITE_FRAGMENT_SHADER);
    this.noMask = pool.uploadMask(new Uint8Array([255]), 1, 1);
    this.program.use();
    gl.uniform1i(this.program.uniform('u_backdrop'), BACKDROP_UNIT);
    gl.uniform1i(this.program.uniform('u_layer'), LAYER_UNIT);
    gl.uniform1i(this.program.uniform('u_mask'), MASK_UNIT);
    this.maskViewProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, MASK_VIEW_FRAGMENT_SHADER);
    this.maskViewProgram.use();
    gl.uniform1i(this.maskViewProgram.uniform('u_maskView'), MASK_UNIT);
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
   * pool. Throws before any GPU work for layers the flat compositor does not support.
   */
  composite(
    layers: readonly Layer[],
    canvas: CanvasSize,
    textureFor: TextureLookup,
  ): PooledTexture {
    const steps = this.plan(layers, canvas, textureFor);
    const { gl } = this;

    let backdrop = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, backdrop.framebuffer);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (steps.length === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return backdrop;
    }

    let target = this.pool.acquire('rgba16f', canvas.width, canvas.height);
    gl.disable(gl.BLEND);
    this.program.use();
    try {
      for (const step of steps) {
        const { layer } = step;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        bindTexture(gl, BACKDROP_UNIT, backdrop);
        bindTexture(gl, LAYER_UNIT, step.pixels);
        bindTexture(gl, MASK_UNIT, step.mask ?? this.noMask);
        gl.uniform1i(this.program.uniform('u_hasMask'), step.mask ? 1 : 0);
        gl.uniform1f(this.program.uniform('u_opacity'), layer.opacity);
        gl.uniform2i(this.program.uniform('u_layerOffset'), layer.offsetX, layer.offsetY);
        gl.uniform2i(this.program.uniform('u_layerSize'), layer.width, layer.height);
        gl.uniform1i(this.program.uniform('u_mode'), BLEND_MODE_INDEX[layer.blendMode]);
        drawFullscreenTriangle(gl);
        this.onDraw();
        // The result becomes the next backdrop; the old backdrop is the next target.
        [backdrop, target] = [target, backdrop];
      }
    } catch (error) {
      this.pool.release(backdrop);
      this.pool.release(target);
      throw error;
    } finally {
      for (const unit of [BACKDROP_UNIT, LAYER_UNIT, MASK_UNIT]) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.useProgram(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    this.pool.release(target);
    return backdrop;
  }

  dispose(): void {
    this.program.dispose();
    this.maskViewProgram.dispose();
    this.pool.release(this.noMask);
  }

  /** Validates the stack like the CPU reference and resolves every texture a draw needs. */
  private plan(layers: readonly Layer[], canvas: CanvasSize, textureFor: TextureLookup): Step[] {
    const steps: Step[] = [];
    for (const layer of layers) {
      if (!layer.visible) continue;
      if (layer.kind === 'group') throw new NotYetSupportedError('GROUP', layer.id);
      if (layer.kind === 'adjustment') throw new NotYetSupportedError('ADJUSTMENT', layer.id);
      if (layer.clipped) throw new NotYetSupportedError('CLIPPING', layer.id);
      if (!Number.isInteger(layer.offsetX) || !Number.isInteger(layer.offsetY)) {
        throw new RangeError(
          `Layer ${layer.id} has a fractional offset; only integers are supported`,
        );
      }
      const pixels = requireTexture(textureFor, layer.buffer, layer.id);
      const mask =
        layer.mask && layer.mask.enabled
          ? requireTexture(textureFor, layer.mask.buffer, layer.id)
          : null;
      if (mask && (mask.width !== canvas.width || mask.height !== canvas.height)) {
        throw new RangeError(`Mask of layer ${layer.id} must be ${canvas.width}×${canvas.height}`);
      }
      if (layer.opacity <= 0) continue;
      // Entirely outside the canvas: contributes nothing, so skip the draw.
      if (
        layer.offsetX >= canvas.width ||
        layer.offsetY >= canvas.height ||
        layer.offsetX + layer.width <= 0 ||
        layer.offsetY + layer.height <= 0
      ) {
        continue;
      }
      steps.push({ layer, pixels, mask });
    }
    return steps;
  }
}

interface Step {
  layer: PixelLayer;
  pixels: PooledTexture;
  mask: PooledTexture | null;
}

function requireTexture(textureFor: TextureLookup, id: BufferId, layerId: string): PooledTexture {
  const texture = textureFor(id);
  if (!texture) throw new Error(`Buffer ${id} of layer ${layerId} is missing`);
  return texture;
}

function bindTexture(gl: WebGL2RenderingContext, unit: number, texture: PooledTexture): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture.texture);
}
