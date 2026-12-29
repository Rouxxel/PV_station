// Screen-space live adjustment preview pass. See shaders/liveAdjustment.glsl.ts for the
// sampling and quantization contract; this class owns the program, small constant textures and
// the per-draw Curves LUT uploads.

import { buildCurveLut } from '../core/adjustments/curves.ts';
import type { ExtendedAdjustment } from '../core/adjustments/extended.ts';
import type { AdjustmentLayer, PixelLayer } from '../core/document/types.ts';
import type { Mat3 } from '../core/geometry/viewport.ts';
import {
  normalizedAmount,
  setAdjustmentUniforms,
  strengthWeightedTint,
} from './adjustmentUniforms.ts';
import { createProgram, type Program } from './gl/program.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';
import { ADJUSTMENT_TYPE_INDEX } from './shaders/adjustments.glsl.ts';
import {
  LIVE_ADJUSTMENT_FRAGMENT_SHADER,
  MAX_LIVE_EXTENDED_SUFFIX,
} from './shaders/liveAdjustment.glsl.ts';
import { PRESENT_VERTEX_SHADER, BLEND_MODE_INDEX } from './shaders/composite.glsl.ts';

const BELOW_UNIT = 0;
const PIXEL_UNIT = 1;
const ADJUSTMENT_MASK_UNIT = 2;
const CURVE_RGB_UNIT = 3;
const CURVE_R_UNIT = 4;
const CURVE_G_UNIT = 5;
const CURVE_B_UNIT = 6;
const PIXEL_MASK_UNIT = 7;
const CURVE_LUT_SIZE = 256;

export interface LiveAdjustmentPixelInput {
  readonly layer: PixelLayer;
  readonly texture: PooledTexture;
  readonly mask: PooledTexture | null;
}

export type LiveExtendedAdjustmentLayer = AdjustmentLayer & { adjustment: ExtendedAdjustment };

export interface LiveAdjustmentPreviewInput {
  readonly docWidth: number;
  readonly docHeight: number;
  readonly docToClip: Mat3;
  readonly canvasHeight: number;
  readonly checkerSize: number;
  readonly checkerLight: readonly [number, number, number];
  readonly checkerDark: readonly [number, number, number];
  /** True when document intermediates are RGBA16F rather than the premultiplied RGBA8 fallback. */
  readonly halfIntermediate: boolean;
  /** Borrowed cached composite below the adjustment, or null when the adjustment is at the bottom. */
  readonly below: PooledTexture | null;
  readonly adjustment: AdjustmentLayer;
  readonly adjustmentMask: PooledTexture | null;
  readonly extendedSuffix: readonly LiveExtendedAdjustmentLayer[];
  readonly pixel: LiveAdjustmentPixelInput | null;
}

interface CurveLutTextures {
  rgb: PooledTexture;
  r: PooledTexture;
  g: PooledTexture;
  b: PooledTexture;
}

function bindTexture(gl: WebGL2RenderingContext, unit: number, texture: PooledTexture): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture.texture);
}

/**
 * Draws the live adjustment fast path directly into the canvas framebuffer. The pass uses the
 * present vertex stage exactly, so its `v_doc` interpolation — and therefore the document texel
 * selected by every screen fragment — cannot drift from the normal present path.
 */
export class LiveAdjustmentPreviewPass {
  private readonly program: Program;
  private readonly quad: WebGLVertexArrayObject;
  private readonly whiteMask: PooledTexture;
  private readonly identityCurveLut: PooledTexture;
  private readonly suffixParams = new Float32Array(MAX_LIVE_EXTENDED_SUFFIX * 3);
  private readonly suffixShadow = new Float32Array(MAX_LIVE_EXTENDED_SUFFIX * 3);
  private readonly suffixHighlight = new Float32Array(MAX_LIVE_EXTENDED_SUFFIX * 3);

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
    private readonly onDraw: () => void = () => undefined,
  ) {
    this.program = createProgram(gl, PRESENT_VERTEX_SHADER, LIVE_ADJUSTMENT_FRAGMENT_SHADER);
    this.quad = gl.createVertexArray();
    this.whiteMask = pool.uploadMask(new Uint8Array([255]), 1, 1);
    this.identityCurveLut = pool.uploadMask(
      Uint8Array.from({ length: CURVE_LUT_SIZE }, (_, index) => index),
      CURVE_LUT_SIZE,
      1,
    );
    this.program.use();
    gl.uniform1i(this.program.uniform('u_below'), BELOW_UNIT);
    gl.uniform1i(this.program.uniform('u_pixel'), PIXEL_UNIT);
    gl.uniform1i(this.program.uniform('u_adjustmentMask'), ADJUSTMENT_MASK_UNIT);
    gl.uniform1i(this.program.uniform('u_pixelMask'), PIXEL_MASK_UNIT);
    gl.uniform1i(this.program.uniform('u_curveRgb'), CURVE_RGB_UNIT);
    gl.uniform1i(this.program.uniform('u_curveR'), CURVE_R_UNIT);
    gl.uniform1i(this.program.uniform('u_curveG'), CURVE_G_UNIT);
    gl.uniform1i(this.program.uniform('u_curveB'), CURVE_B_UNIT);
    gl.useProgram(null);
  }

  draw(input: LiveAdjustmentPreviewInput): void {
    const { gl } = this;
    let luts: CurveLutTextures | null = null;
    try {
      if (input.adjustment.adjustment.type === 'curves') {
        luts = this.uploadCurveLuts(input.adjustment);
      }
      this.program.use();
      gl.uniformMatrix3fv(this.program.uniform('u_docToClip'), false, input.docToClip);
      gl.uniform2f(this.program.uniform('u_docSize'), input.docWidth, input.docHeight);
      gl.uniform2i(this.program.uniform('u_docPixels'), input.docWidth, input.docHeight);
      gl.uniform1i(this.program.uniform('u_halfIntermediate'), input.halfIntermediate ? 1 : 0);
      gl.uniform1f(this.program.uniform('u_canvasHeight'), input.canvasHeight);
      gl.uniform1f(this.program.uniform('u_checkerSize'), input.checkerSize);
      gl.uniform3f(this.program.uniform('u_checkerLight'), ...input.checkerLight);
      gl.uniform3f(this.program.uniform('u_checkerDark'), ...input.checkerDark);

      bindTexture(gl, BELOW_UNIT, input.below ?? this.whiteMask);
      bindTexture(gl, ADJUSTMENT_MASK_UNIT, input.adjustmentMask ?? this.whiteMask);
      bindTexture(gl, CURVE_RGB_UNIT, luts?.rgb ?? this.identityCurveLut);
      bindTexture(gl, CURVE_R_UNIT, luts?.r ?? this.identityCurveLut);
      bindTexture(gl, CURVE_G_UNIT, luts?.g ?? this.identityCurveLut);
      bindTexture(gl, CURVE_B_UNIT, luts?.b ?? this.identityCurveLut);
      gl.uniform1i(this.program.uniform('u_hasBelow'), input.below ? 1 : 0);
      gl.uniform1i(this.program.uniform('u_hasAdjustmentMask'), input.adjustmentMask ? 1 : 0);
      gl.uniform1f(this.program.uniform('u_adjustmentOpacity'), input.adjustment.opacity);
      gl.uniform1i(
        this.program.uniform('u_adjustmentMode'),
        BLEND_MODE_INDEX[input.adjustment.blendMode],
      );
      setAdjustmentUniforms(gl, this.program, input.adjustment);
      this.setExtendedSuffixUniforms(input.extendedSuffix);

      const pixel = input.pixel;
      bindTexture(gl, PIXEL_UNIT, pixel?.texture ?? this.whiteMask);
      bindTexture(gl, PIXEL_MASK_UNIT, pixel?.mask ?? this.whiteMask);
      gl.uniform1i(this.program.uniform('u_hasPixel'), pixel ? 1 : 0);
      gl.uniform1i(this.program.uniform('u_hasPixelMask'), pixel?.mask ? 1 : 0);
      gl.uniform1f(this.program.uniform('u_pixelOpacity'), pixel?.layer.opacity ?? 1);
      gl.uniform2i(
        this.program.uniform('u_pixelOffset'),
        pixel?.layer.offsetX ?? 0,
        pixel?.layer.offsetY ?? 0,
      );
      gl.uniform2i(
        this.program.uniform('u_pixelSize'),
        pixel?.layer.width ?? 0,
        pixel?.layer.height ?? 0,
      );
      gl.uniform1i(
        this.program.uniform('u_pixelMode'),
        BLEND_MODE_INDEX[pixel?.layer.blendMode ?? 'normal'],
      );

      gl.bindVertexArray(this.quad);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.onDraw();
    } finally {
      gl.bindVertexArray(null);
      for (const unit of [
        BELOW_UNIT,
        PIXEL_UNIT,
        ADJUSTMENT_MASK_UNIT,
        CURVE_RGB_UNIT,
        CURVE_R_UNIT,
        CURVE_G_UNIT,
        CURVE_B_UNIT,
        PIXEL_MASK_UNIT,
      ]) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.useProgram(null);
      if (luts) {
        this.pool.release(luts.rgb);
        this.pool.release(luts.r);
        this.pool.release(luts.g);
        this.pool.release(luts.b);
      }
    }
  }

  dispose(): void {
    this.program.dispose();
    this.gl.deleteVertexArray(this.quad);
    this.pool.release(this.whiteMask);
    this.pool.release(this.identityCurveLut);
  }

  private setExtendedSuffixUniforms(layers: readonly LiveExtendedAdjustmentLayer[]): void {
    const { gl, program } = this;
    gl.uniform1i(program.uniform('u_extendedCount'), layers.length);
    if (layers.length === 0) return;

    for (const [index, layer] of layers.entries()) {
      const adjustment = layer.adjustment;
      const offset = index * 3;
      this.suffixParams[offset] = ADJUSTMENT_TYPE_INDEX[adjustment.type];
      this.suffixParams[offset + 1] = layer.opacity;
      this.suffixParams[offset + 2] =
        adjustment.type === 'splitTone' ? 0 : normalizedAmount(adjustment.params.amount);

      if (adjustment.type === 'splitTone') {
        const { shadowHue, shadowAmount, highlightHue, highlightAmount } = adjustment.params;
        this.suffixShadow.set(strengthWeightedTint(shadowHue, shadowAmount), offset);
        this.suffixHighlight.set(strengthWeightedTint(highlightHue, highlightAmount), offset);
      }
    }

    const length = layers.length * 3;
    gl.uniform3fv(program.uniform('u_extendedParams[0]'), this.suffixParams, 0, length);
    gl.uniform3fv(program.uniform('u_extendedShadow[0]'), this.suffixShadow, 0, length);
    gl.uniform3fv(program.uniform('u_extendedHighlight[0]'), this.suffixHighlight, 0, length);
  }

  private uploadCurveLuts(layer: AdjustmentLayer): CurveLutTextures {
    if (layer.adjustment.type !== 'curves') throw new Error('curve LUTs requested for non-curves');
    const params = layer.adjustment.params;
    const uploaded: PooledTexture[] = [];
    const upload = (bytes: Uint8Array): PooledTexture => {
      const texture = this.pool.uploadMask(bytes, CURVE_LUT_SIZE, 1);
      uploaded.push(texture);
      return texture;
    };
    try {
      return {
        rgb: upload(buildCurveLut(params.rgb)),
        r: upload(buildCurveLut(params.r)),
        g: upload(buildCurveLut(params.g)),
        b: upload(buildCurveLut(params.b)),
      };
    } catch (error) {
      for (const texture of uploaded) this.pool.release(texture);
      throw error;
    }
  }
}
