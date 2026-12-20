// GPU compositor for flat layer stacks: walks the layers bottom -> top, compositing each
// visible pixel layer onto the running backdrop with COMPOSITE_FRAGMENT_SHADER and applying each
// adjustment layer to that backdrop with ADJUSTMENT_FRAGMENT_SHADER. Both passes ping-pong
// between two document-sized RGBA16F targets (premultiplied RGBA8 when the pool has no float
// render targets).
//
// Scope and errors mirror the CPU reference (src/core/compositing/reference.ts) exactly, so
// both sides agree on what a document means: hidden layers are skipped, groups and clipped
// layers throw `NotYetSupportedError`, fractional offsets throw `RangeError`, and a missing
// buffer throws.
//
// Mask view (Alt-click on a mask thumbnail): `maskView` renders one document-sized r8 mask as
// opaque greyscale instead of the layer stack, so the canvas shows the mask alone.

import { buildCurveLut } from '../core/adjustments/curves.ts';
import type { HslRangeName, LevelsChannel } from '../core/adjustments/types.ts';
import { NotYetSupportedError } from '../core/compositing/reference.ts';
import type { AdjustmentLayer, BufferId, Layer, PixelLayer } from '../core/document/types.ts';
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

export class GpuCompositor {
  private readonly program: Program;
  private readonly adjustmentProgram: Program;
  private readonly maskViewProgram: Program;
  /** 1×1 white mask bound when a layer has no (enabled) mask, so every sampler is valid. */
  private readonly noMask: PooledTexture;
  /** Identity 256×1 r8 LUT bound for non-Curves adjustments, so every LUT sampler is valid. */
  private readonly identityCurveLut: PooledTexture;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
    /** Called once per draw call issued (instrumentation). */
    private readonly onDraw: () => void = () => undefined,
  ) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX_SHADER, COMPOSITE_FRAGMENT_SHADER);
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
    const curveTextures = new Map<AdjustmentStep, CurveLutTextures>();
    try {
      // Upload every Curves LUT before drawing: uploads bind the active texture unit, and this
      // keeps the per-step texture bindings undisturbed. The textures hold the exact LUT bytes.
      gl.activeTexture(gl.TEXTURE0);
      for (const step of steps) {
        if (step.kind === 'adjustment' && step.curveLuts) {
          curveTextures.set(step, this.uploadCurveLuts(step.curveLuts));
        }
      }

      gl.disable(gl.BLEND);
      for (const step of steps) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        bindTexture(gl, BACKDROP_UNIT, backdrop);
        bindTexture(gl, MASK_UNIT, step.mask ?? this.noMask);
        if (step.kind === 'pixel') {
          const { layer } = step;
          this.program.use();
          bindTexture(gl, LAYER_UNIT, step.pixels);
          gl.uniform1i(this.program.uniform('u_hasMask'), step.mask ? 1 : 0);
          gl.uniform1f(this.program.uniform('u_opacity'), layer.opacity);
          gl.uniform2i(this.program.uniform('u_layerOffset'), layer.offsetX, layer.offsetY);
          gl.uniform2i(this.program.uniform('u_layerSize'), layer.width, layer.height);
          gl.uniform1i(this.program.uniform('u_mode'), BLEND_MODE_INDEX[layer.blendMode]);
        } else {
          const { layer } = step;
          this.adjustmentProgram.use();
          const luts = curveTextures.get(step) ?? null;
          bindTexture(gl, CURVE_RGB_UNIT, luts?.rgb ?? this.identityCurveLut);
          bindTexture(gl, CURVE_R_UNIT, luts?.r ?? this.identityCurveLut);
          bindTexture(gl, CURVE_G_UNIT, luts?.g ?? this.identityCurveLut);
          bindTexture(gl, CURVE_B_UNIT, luts?.b ?? this.identityCurveLut);
          gl.uniform1i(this.adjustmentProgram.uniform('u_hasMask'), step.mask ? 1 : 0);
          gl.uniform1f(this.adjustmentProgram.uniform('u_opacity'), layer.opacity);
          gl.uniform1i(this.adjustmentProgram.uniform('u_mode'), BLEND_MODE_INDEX[layer.blendMode]);
          this.setAdjustmentUniforms(layer);
        }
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
      for (const luts of curveTextures.values()) {
        releaseCurveLuts(this.pool, luts);
      }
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
    }
    this.pool.release(target);
    return backdrop;
  }

  dispose(): void {
    this.program.dispose();
    this.adjustmentProgram.dispose();
    this.maskViewProgram.dispose();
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
    const steps: Step[] = [];
    for (const layer of layers) {
      if (!layer.visible) continue;
      if (layer.kind === 'group') throw new NotYetSupportedError('GROUP', layer.id);
      if (layer.clipped) throw new NotYetSupportedError('CLIPPING', layer.id);

      if (layer.kind === 'adjustment') {
        const mask =
          layer.mask && layer.mask.enabled
            ? requireTexture(textureFor, layer.mask.buffer, layer.id)
            : null;
        if (mask && (mask.width !== canvas.width || mask.height !== canvas.height)) {
          throw new RangeError(
            `Mask of layer ${layer.id} must be ${canvas.width}×${canvas.height}`,
          );
        }
        if (layer.opacity <= 0) continue;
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
        steps.push({ kind: 'adjustment', layer, mask, curveLuts });
        continue;
      }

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
      steps.push({ kind: 'pixel', layer, pixels, mask });
    }
    return steps;
  }
}

interface PixelStep {
  kind: 'pixel';
  layer: PixelLayer;
  pixels: PooledTexture;
  mask: PooledTexture | null;
}

interface AdjustmentStep {
  kind: 'adjustment';
  layer: AdjustmentLayer;
  mask: PooledTexture | null;
  curveLuts: CurveLutData | null;
}

type Step = PixelStep | AdjustmentStep;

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

function requireTexture(textureFor: TextureLookup, id: BufferId, layerId: string): PooledTexture {
  const texture = textureFor(id);
  if (!texture) throw new Error(`Buffer ${id} of layer ${layerId} is missing`);
  return texture;
}

function bindTexture(gl: WebGL2RenderingContext, unit: number, texture: PooledTexture): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture.texture);
}
