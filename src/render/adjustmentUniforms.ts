// Uniform packing shared by the document-space adjustment pass and the live-preview fast path.

import { tintVector } from '../core/adjustments/extended.ts';
import type { LevelsChannel } from '../core/adjustments/types.ts';
import type { AdjustmentLayer } from '../core/document/types.ts';
import type { Program } from './gl/program.ts';
import { ADJUSTMENT_TYPE_INDEX, HSL_RANGE_UNIFORM } from './shaders/adjustments.glsl.ts';

export function normalizedAmount(amount: number): number {
  return Math.min(1, Math.max(-1, amount / 100));
}

export function strengthWeightedTint(hue: number, amount: number): [number, number, number] {
  const [r, g, b] = tintVector(hue);
  const strength = Math.max(0, normalizedAmount(amount));
  return [r * strength, g * strength, b * strength];
}

/** Sets the numeric uniforms of one adjustment layer (Curves textures are bound by the draw). */
export function setAdjustmentUniforms(
  gl: WebGL2RenderingContext,
  program: Program,
  layer: AdjustmentLayer,
): void {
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
      for (const [range, uniform] of Object.entries(HSL_RANGE_UNIFORM) as [
        keyof typeof HSL_RANGE_UNIFORM,
        string,
      ][]) {
        const values = params.ranges[range];
        gl.uniform3f(program.uniform(uniform), values.hue, values.saturation, values.lightness);
      }
      break;
    }
    case 'levels': {
      const params = adjustment.params;
      const channel = (values: LevelsChannel, inUniform: string, outUniform: string): void => {
        gl.uniform4f(program.uniform(inUniform), values.inBlack, values.inWhite, values.gamma, 0);
        gl.uniform2f(program.uniform(outUniform), values.outBlack, values.outWhite);
      };
      channel(params.rgb, 'u_levelsRgbIn', 'u_levelsRgbOut');
      channel(params.r, 'u_levelsRIn', 'u_levelsROut');
      channel(params.g, 'u_levelsGIn', 'u_levelsGOut');
      channel(params.b, 'u_levelsBIn', 'u_levelsBOut');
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
    case 'curves':
      // Curves parameters are exact byte LUT textures, not numeric uniforms.
      break;
    case 'splitTone': {
      const { highlightHue, highlightAmount, shadowHue, shadowAmount } = adjustment.params;
      const setTint = (uniform: string, hue: number, amount: number): void => {
        gl.uniform3f(program.uniform(uniform), ...strengthWeightedTint(hue, amount));
      };
      setTint('u_splitToneShadow', shadowHue, shadowAmount);
      setTint('u_splitToneHighlight', highlightHue, highlightAmount);
      break;
    }
    default:
      gl.uniform1f(program.uniform('u_amount'), normalizedAmount(adjustment.params.amount));
  }
}
