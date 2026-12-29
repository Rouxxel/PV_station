// GPU brush engine: renders the dabs of one stroke into a float stroke mask and applies
// `opacity · mask` to the stroke target (a premultiplied colour layer texture or an r8 mask)
// in a separate result texture. The target itself is never written, so the result can be
// recomputed from it at any time and the caller decides when to commit (and what to undo).
//
// Maths and conventions: src/core/brush/dabs.ts (`referenceStroke` is the CPU oracle) and
// src/render/shaders/brush.glsl.ts. Dab coordinates are target pixels (a layer with an offset
// translates them before calling).
//
// Selection clip: `params.clip` (target-sized coverage bytes) is uploaded as an r8 texture for
// the stroke and multiplies the applied effect, so unselected pixels keep their exact value.
//
// Precision: the stroke mask is R16F (11 significant bits) when float render targets exist,
// so a stroke matches the CPU reference within 1-2/255; without them it falls back to R8 and
// every overlapping dab re-quantises the mask to 8 bits.
//
// GL state: by default every public method restores the bindings and the fixed-function state it
// touches (framebuffers, viewport, program, texture units 0-2, VAO, array buffer, blend, scissor,
// clear colour), so the engine can run between arbitrary GL passes. The renderer opts out of that
// per-operation isolation because its compositor and present passes already establish every piece
// of state they use; saving/restoring dozens of immutable values on every dab batch costs several
// milliseconds at 4K.

import {
  brushHardness,
  clipRect,
  dabRect,
  maskGrey,
  unionRect,
  type Dab,
  type StrokeApplyParams,
} from '../core/brush/dabs.ts';
import type { Rect } from '../core/document/types.ts';
import { createProgram, drawFullscreenTriangle, FULLSCREEN_VERTEX_SHADER } from './gl/program.ts';
import type { Program } from './gl/program.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';
import {
  APPLY_FRAGMENT_SHADER,
  APPLY_MODE,
  DAB_FRAGMENT_SHADER,
  DAB_VERTEX_SHADER,
} from './shaders/brush.glsl.ts';

export type StrokeParams = StrokeApplyParams;

export interface BrushEngineOptions {
  /** True (the default) restores external GL state around every operation. */
  isolateState?: boolean;
}

export interface StrokeResult {
  /** Target with the stroke applied; owned by the caller (release it to the pool). */
  texture: PooledTexture;
  /** Pixels the stroke can have changed, clipped to the target, or null without dabs. */
  dirtyRect: Rect | null;
}

interface MaskTexture {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  width: number;
  height: number;
}

interface ActiveStroke {
  target: PooledTexture;
  result: PooledTexture;
  params: StrokeParams;
  /** Selection clip texture (r8, target-sized), or null without a selection. */
  clip: PooledTexture | null;
  dirty: Rect | null;
  /** Area whose result is older than the mask. */
  stale: Rect | null;
}

const TARGET_UNIT = 0;
const MASK_UNIT = 1;
const CLIP_UNIT = 2;
const UNITS = [TARGET_UNIT, MASK_UNIT, CLIP_UNIT];
const FLOATS_PER_DAB = 4;

export class BrushEngine {
  private readonly dabProgram: Program;
  private readonly applyProgram: Program;
  private readonly vao: WebGLVertexArrayObject;
  private readonly dabBuffer: WebGLBuffer;
  private mask: MaskTexture | null = null;
  private stroke: ActiveStroke | null = null;
  private readonly isolateState: boolean;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
    options: BrushEngineOptions = {},
  ) {
    this.isolateState = options.isolateState !== false;
    this.dabProgram = createProgram(gl, DAB_VERTEX_SHADER, DAB_FRAGMENT_SHADER);
    this.applyProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, APPLY_FRAGMENT_SHADER);
    this.dabBuffer = gl.createBuffer();
    this.vao = gl.createVertexArray();
    withSavedState(gl, () => {
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dabBuffer);
      const location = this.dabProgram.attribute('a_dab');
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, FLOATS_PER_DAB, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(location, 1);
    });
  }

  get active(): boolean {
    return this.stroke !== null;
  }

  /** Cumulative dirty rect of the current stroke (clipped to the target), or null. */
  get dirtyRect(): Rect | null {
    return this.stroke?.dirty ?? null;
  }

  /** Starts a stroke on `target` (`rgba8`/`rgba16f` colour or `r8` mask texture). */
  beginStroke(target: PooledTexture, params: StrokeParams): void {
    if (this.stroke) {
      throw new Error('A stroke is already in progress; end or cancel it first.');
    }
    const { gl } = this;
    const clipData = params.clip ?? null;
    if (clipData && clipData.length !== target.width * target.height) {
      throw new RangeError(
        `Stroke clip must have ${target.width * target.height} values, got ${clipData.length}.`,
      );
    }
    const mask = this.maskFor(target.width, target.height);
    let result: PooledTexture | undefined;
    let clip: PooledTexture | null = null;
    withSavedState(gl, () => {
      // Allocating a pooled texture rebinds the framebuffer, so it happens inside the guard.
      result = this.pool.acquire(target.requestedFormat, target.width, target.height);
      if (clipData) {
        // Uploads bind on the active unit: use the clip's own unit, restored by the guard.
        gl.activeTexture(gl.TEXTURE0 + CLIP_UNIT);
        clip = this.pool.uploadMask(clipData, target.width, target.height);
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.bindFramebuffer(gl.FRAMEBUFFER, mask.framebuffer);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      // The result starts as an exact copy of the target; strokes only rewrite dirty pixels.
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, result.framebuffer);
      const { width, height } = target;
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    });
    if (!result) throw new Error('Stroke result texture was not allocated.');
    this.stroke = { target, result, params: { ...params }, clip, dirty: null, stale: null };
  }

  /** Stamps dabs into the stroke mask; returns the target-space rect they touched. */
  addDabs(dabs: readonly Dab[]): Rect | null {
    const stroke = this.requireStroke();
    const { gl } = this;
    const { width, height } = stroke.target;
    const visible = dabs.filter((dab) => clipRect(dabRect(dab), width, height) !== null);
    if (visible.length === 0) return null;

    const data = new Float32Array(visible.length * FLOATS_PER_DAB);
    let added: Rect | null = null;
    visible.forEach((dab, i) => {
      data.set([dab.x, dab.y, dab.size, dab.flowAlpha], i * FLOATS_PER_DAB);
      added = unionRect(added, clipRect(dabRect(dab), width, height));
    });

    const mask = this.maskFor(width, height);
    this.runDabPass(() => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, mask.framebuffer);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
      this.dabProgram.use();
      gl.uniform2f(this.dabProgram.uniform('u_targetSize'), width, height);
      gl.uniform2f(
        this.dabProgram.uniform('u_tip'),
        brushHardness(stroke.params.hardness, stroke.params.shape),
        stroke.params.shape === 'square' ? 1 : 0,
      );
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dabBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, visible.length);
    });
    stroke.dirty = unionRect(stroke.dirty, added);
    stroke.stale = unionRect(stroke.stale, added);
    return added;
  }

  /** The target with the stroke so far applied (owned by the engine until `endStroke`). */
  get previewTexture(): PooledTexture {
    const stroke = this.requireStroke();
    this.applyStale(stroke);
    return stroke.result;
  }

  /** Finishes the stroke; the caller owns the returned texture. */
  endStroke(): StrokeResult {
    const stroke = this.requireStroke();
    this.applyStale(stroke);
    this.stroke = null;
    if (stroke.clip) this.pool.release(stroke.clip);
    return { texture: stroke.result, dirtyRect: stroke.dirty };
  }

  /** Drops the stroke and its result texture; the target was never touched. */
  cancelStroke(): void {
    if (!this.stroke) return;
    this.pool.release(this.stroke.result);
    if (this.stroke.clip) this.pool.release(this.stroke.clip);
    this.stroke = null;
  }

  dispose(): void {
    this.cancelStroke();
    this.deleteMask();
    this.dabProgram.dispose();
    this.applyProgram.dispose();
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.dabBuffer);
  }

  private applyStale(stroke: ActiveStroke): void {
    const rect = stroke.stale;
    if (!rect) return;
    const { gl } = this;
    const mask = this.maskFor(stroke.target.width, stroke.target.height);
    const { params } = stroke;
    const isMask = stroke.target.format === 'r8';
    const erase = params.mode === 'erase';
    const mode = isMask
      ? erase
        ? APPLY_MODE.eraseMask
        : APPLY_MODE.paintMask
      : erase
        ? APPLY_MODE.eraseColor
        : APPLY_MODE.paintColor;

    this.runApplyPass(() => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, stroke.result.framebuffer);
      gl.viewport(0, 0, stroke.target.width, stroke.target.height);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(rect.x, rect.y, rect.width, rect.height);
      gl.disable(gl.BLEND);
      gl.colorMask(true, true, true, true);
      const program = this.applyProgram;
      program.use();
      gl.activeTexture(gl.TEXTURE0 + TARGET_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, stroke.target.texture);
      gl.activeTexture(gl.TEXTURE0 + MASK_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, mask.texture);
      gl.uniform1i(program.uniform('u_target'), TARGET_UNIT);
      gl.uniform1i(program.uniform('u_mask'), MASK_UNIT);
      gl.uniform1f(program.uniform('u_opacity'), Math.min(1, Math.max(0, params.opacity)));
      gl.uniform1i(program.uniform('u_mode'), mode);
      gl.uniform3f(
        program.uniform('u_color'),
        params.color[0] / 255,
        params.color[1] / 255,
        params.color[2] / 255,
      );
      gl.uniform1f(program.uniform('u_grey'), maskGrey(params) / 255);
      gl.activeTexture(gl.TEXTURE0 + CLIP_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, stroke.clip?.texture ?? null);
      gl.uniform1i(program.uniform('u_clip'), CLIP_UNIT);
      gl.uniform1i(program.uniform('u_useClip'), stroke.clip ? 1 : 0);
      drawFullscreenTriangle(gl);
    });
    stroke.stale = null;
  }

  /** Runs a dab pass with external-state isolation unless this engine is renderer-owned. */
  private runDabPass(draw: () => void): void {
    if (this.isolateState) withSavedState(this.gl, draw);
    else draw();
  }

  /** Runs an apply pass with external-state isolation unless this engine is renderer-owned. */
  private runApplyPass(draw: () => void): void {
    if (this.isolateState) withSavedState(this.gl, draw);
    else draw();
  }

  private requireStroke(): ActiveStroke {
    if (!this.stroke) {
      throw new Error('No stroke in progress; call beginStroke first.');
    }
    return this.stroke;
  }

  /** The stroke mask for a target size: R16F with float render targets, R8 otherwise. */
  private maskFor(width: number, height: number): MaskTexture {
    if (this.mask && this.mask.width === width && this.mask.height === height) {
      return this.mask;
    }
    this.deleteMask();
    const { gl } = this;
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    withSavedState(gl, () => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, this.pool.floatFallback ? gl.R8 : gl.R16F, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
        gl.deleteFramebuffer(framebuffer);
        gl.deleteTexture(texture);
        throw new Error(`Stroke mask ${width}x${height} is incomplete (0x${status.toString(16)}).`);
      }
    });
    this.mask = { texture, framebuffer, width, height };
    return this.mask;
  }

  private deleteMask(): void {
    if (!this.mask) return;
    this.gl.deleteFramebuffer(this.mask.framebuffer);
    this.gl.deleteTexture(this.mask.texture);
    this.mask = null;
  }
}

/** Runs `draw` and restores every piece of GL state the brush engine may change. */
function withSavedState(gl: WebGL2RenderingContext, draw: () => void): void {
  const drawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const readFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
  const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
  const textures = UNITS.map((unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    return gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
  });
  gl.activeTexture(activeTexture);
  const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
  const arrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
  const blend = gl.isEnabled(gl.BLEND);
  const blendState = [
    gl.BLEND_SRC_RGB,
    gl.BLEND_DST_RGB,
    gl.BLEND_SRC_ALPHA,
    gl.BLEND_DST_ALPHA,
    gl.BLEND_EQUATION_RGB,
    gl.BLEND_EQUATION_ALPHA,
  ].map((name) => gl.getParameter(name) as number);
  const scissorTest = gl.isEnabled(gl.SCISSOR_TEST);
  const scissor = gl.getParameter(gl.SCISSOR_BOX) as Int32Array;
  const clearColor = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
  const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];

  try {
    draw();
  } finally {
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFramebuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFramebuffer);
    gl.viewport(viewport[0] ?? 0, viewport[1] ?? 0, viewport[2] ?? 0, viewport[3] ?? 0);
    gl.useProgram(program);
    UNITS.forEach((unit, i) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, textures[i] ?? null);
    });
    gl.activeTexture(activeTexture);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, arrayBuffer);
    setEnabled(gl, gl.BLEND, blend);
    const [srcRgb, dstRgb, srcAlpha, dstAlpha, eqRgb, eqAlpha] = blendState as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    gl.blendFuncSeparate(srcRgb, dstRgb, srcAlpha, dstAlpha);
    gl.blendEquationSeparate(eqRgb, eqAlpha);
    setEnabled(gl, gl.SCISSOR_TEST, scissorTest);
    gl.scissor(scissor[0] ?? 0, scissor[1] ?? 0, scissor[2] ?? 0, scissor[3] ?? 0);
    gl.clearColor(clearColor[0] ?? 0, clearColor[1] ?? 0, clearColor[2] ?? 0, clearColor[3] ?? 0);
    gl.colorMask(
      colorMask[0] ?? true,
      colorMask[1] ?? true,
      colorMask[2] ?? true,
      colorMask[3] ?? true,
    );
  }
}

function setEnabled(gl: WebGL2RenderingContext, cap: number, enabled: boolean): void {
  if (enabled) gl.enable(cap);
  else gl.disable(cap);
}
