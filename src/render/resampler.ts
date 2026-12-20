// GPU resampling: runs the pass in `shaders/resample.glsl.ts` on a source texture (or CPU pixels)
// and returns the resampled texture or straight pixels through the pool's readback. It is a
// standalone host module, like `BrushEngine`, so Free Transform / Image Size / Rotate can use it
// with whichever context and pool they render with.
//
// GL state: every public method restores the bindings and fixed-function state it touches
// (framebuffers, viewport, program, the source texture unit, vertex array, blend, scissor,
// colour mask).

import type { ResampleMethod } from '../core/geometry/resample.ts';
import type { Mat3 } from '../core/geometry/viewport.ts';
import {
  createProgram,
  drawFullscreenTriangle,
  FULLSCREEN_VERTEX_SHADER,
  type Program,
} from './gl/program.ts';
import type { PooledTexture, TexturePool } from './gl/textures.ts';
import { RESAMPLE_FRAGMENT_SHADER, RESAMPLE_METHOD_INDEX } from './shaders/resample.glsl.ts';

const SOURCE_UNIT = 0;

export class Resampler {
  private program: Program | null = null;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pool: TexturePool,
  ) {}

  /**
   * Resamples `source` into a new pooled texture of `dstW × dstH` (same requested format; an r8
   * source gives an r8 result). `inverseMap` maps destination → source coordinates. The caller
   * releases the result to the pool.
   */
  resampleTexture(
    source: PooledTexture,
    dstW: number,
    dstH: number,
    inverseMap: Mat3,
    method: ResampleMethod,
  ): PooledTexture {
    const { gl, pool } = this;
    const isMask = source.format === 'r8';
    let result: PooledTexture | undefined;
    withSavedState(gl, () => {
      // Allocation rebinds the framebuffer: do it inside the guard, before drawing.
      result = pool.acquire(source.requestedFormat, dstW, dstH);
      this.program ??= createProgram(gl, FULLSCREEN_VERTEX_SHADER, RESAMPLE_FRAGMENT_SHADER);
      const program = this.program;
      gl.bindFramebuffer(gl.FRAMEBUFFER, result.framebuffer);
      gl.viewport(0, 0, dstW, dstH);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.colorMask(true, true, true, true);
      program.use();
      gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, source.texture);
      gl.uniform1i(program.uniform('u_source'), SOURCE_UNIT);
      gl.uniform2i(program.uniform('u_sourceSize'), source.width, source.height);
      gl.uniformMatrix3fv(program.uniform('u_inverse'), false, inverseMap);
      gl.uniform1i(program.uniform('u_method'), RESAMPLE_METHOD_INDEX[method]);
      gl.uniform1i(program.uniform('u_isMask'), isMask ? 1 : 0);
      drawFullscreenTriangle(gl);
    });
    return result!;
  }

  /** Straight RGBA8 in, straight RGBA8 out (via an `rgba16f` texture and the pool readback). */
  resample(
    src: Uint8ClampedArray | Uint8Array,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    inverseMap: Mat3,
    method: ResampleMethod,
  ): Uint8ClampedArray {
    return this.run(
      () => this.pool.upload(src, srcW, srcH, 'rgba16f'),
      (texture) => this.pool.readback(texture),
      dstW,
      dstH,
      inverseMap,
      method,
    );
  }

  /** 8-bit mask in, 8-bit mask out (r8 textures). */
  resampleAlpha(
    src: Uint8Array | Uint8ClampedArray,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    inverseMap: Mat3,
    method: ResampleMethod,
  ): Uint8Array {
    return this.run(
      () => this.pool.uploadMask(Uint8Array.from(src), srcW, srcH),
      (texture) => this.pool.readbackMask(texture),
      dstW,
      dstH,
      inverseMap,
      method,
    );
  }

  dispose(): void {
    this.program?.dispose();
    this.program = null;
  }

  private run<T>(
    upload: () => PooledTexture,
    read: (texture: PooledTexture) => T,
    dstW: number,
    dstH: number,
    inverseMap: Mat3,
    method: ResampleMethod,
  ): T {
    const { gl, pool } = this;
    let source: PooledTexture | undefined;
    // Uploads bind the ACTIVE unit: keep the caller's binding on that unit intact.
    withSavedState(gl, () => {
      gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
      source = upload();
    });
    let result: PooledTexture | undefined;
    try {
      result = this.resampleTexture(source!, dstW, dstH, inverseMap, method);
      let pixels: T | undefined;
      withSavedState(gl, () => {
        pixels = read(result!);
      });
      return pixels!;
    } finally {
      pool.release(source!);
      if (result) pool.release(result);
    }
  }
}

/** Runs `draw` and restores every piece of GL state the resampler may change. */
function withSavedState(gl: WebGL2RenderingContext, draw: () => void): void {
  const drawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const readFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
  const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
  gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
  const sourceBinding = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
  gl.activeTexture(activeTexture);
  const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
  const blend = gl.isEnabled(gl.BLEND);
  const scissorTest = gl.isEnabled(gl.SCISSOR_TEST);
  const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];
  try {
    draw();
  } finally {
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFramebuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFramebuffer);
    gl.viewport(viewport[0] ?? 0, viewport[1] ?? 0, viewport[2] ?? 0, viewport[3] ?? 0);
    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, sourceBinding);
    gl.activeTexture(activeTexture);
    gl.bindVertexArray(vao);
    setEnabled(gl, gl.BLEND, blend);
    setEnabled(gl, gl.SCISSOR_TEST, scissorTest);
    gl.colorMask(
      colorMask[0] ?? true,
      colorMask[1] ?? true,
      colorMask[2] ?? true,
      colorMask[3] ?? true,
    );
  }
}

function setEnabled(gl: WebGL2RenderingContext, capability: number, enabled: boolean): void {
  if (enabled) gl.enable(capability);
  else gl.disable(capability);
}
