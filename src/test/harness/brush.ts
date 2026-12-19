// Brush engine probes for e2e/gpu/brush.spec.ts. Every function takes and returns plain data so
// it can be called through page.evaluate; the CPU reference runs here too, so the spec compares
// both results in one assertion.

import {
  dabCoverage,
  defaultBrushParams,
  referenceStroke,
  strokeDabs,
  type BrushParams,
  type Dab,
  type StrokePoint,
} from '../../core/brush/dabs.ts';
import type { Rect } from '../../core/document/types.ts';
import { BrushEngine } from '../../render/brushEngine.ts';
import { createGlContext, type GlContext } from '../../render/gl/context.ts';
import { TexturePool, type PooledTexture } from '../../render/gl/textures.ts';

let shared: GlContext | undefined;

/** One context per page: browsers cap the number of live WebGL contexts. */
function context(): GlContext {
  shared ??= createGlContext(document.createElement('canvas'));
  return shared;
}

export interface Comparison {
  gpu: number[];
  cpu: number[];
}

/**
 * One dab painted with grey 255 at full opacity and flow onto a black r8 target: the result is
 * 255 · coverage, compared with the unrounded CPU coverage.
 */
export function dabCoverageCase(dab: Dab, hardness: number, width: number, height: number) {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const engine = new BrushEngine(gl, pool);
  try {
    const target = pool.uploadMask(new Uint8Array(width * height), width, height);
    engine.beginStroke(target, {
      ...defaultBrushParams(),
      hardness,
      grey: 255,
    });
    engine.addDabs([dab]);
    const { texture } = engine.endStroke();
    const gpu = Array.from(pool.readbackMask(texture));
    const cpu: number[] = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        cpu.push(255 * dabCoverage(dab, hardness, x, y));
      }
    }
    assertNoGlError(gl);
    return { gpu, cpu } satisfies Comparison;
  } finally {
    engine.dispose();
    pool.dispose();
  }
}

export interface StrokeCase {
  /** `rgba8`: straight RGBA8 layer pixels; `r8`: 8-bit mask values. */
  kind: 'rgba8' | 'r8';
  width: number;
  height: number;
  pixels: number[];
  points: StrokePoint[];
  params: Partial<BrushParams>;
  /** Dabs are handed to the engine in this many batches, with a preview after each. */
  batches?: number;
  /** Use exactly these dabs instead of the ones generated from `points`. */
  dabs?: Dab[];
}

export interface StrokeOutcome extends Comparison {
  dabCount: number;
  dirtyRect: Rect | null;
  floatMask: boolean;
}

/** Runs a full stroke on the GPU and through `referenceStroke`. */
export function strokeCase(input: StrokeCase): StrokeOutcome {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const engine = new BrushEngine(gl, pool);
  const params = { ...defaultBrushParams(), ...input.params };
  const dabs = input.dabs ?? strokeDabs(input.points, params);
  const { width, height, kind } = input;
  try {
    const target =
      kind === 'r8'
        ? pool.uploadMask(new Uint8Array(input.pixels), width, height)
        : pool.upload(new Uint8ClampedArray(input.pixels), width, height, 'rgba16f');
    engine.beginStroke(target, params);
    const batches = Math.max(1, input.batches ?? 1);
    const per = Math.ceil(dabs.length / batches);
    for (let i = 0; i < dabs.length; i += per) {
      engine.addDabs(dabs.slice(i, i + per));
      void engine.previewTexture;
    }
    const { texture, dirtyRect } = engine.endStroke();
    const gpu = Array.from(read(pool, texture));
    const cpu = Array.from(
      referenceStroke(
        {
          width,
          height,
          channels: kind === 'r8' ? 1 : 4,
          data: new Uint8ClampedArray(input.pixels),
        },
        dabs,
        params,
      ),
    );
    assertNoGlError(gl);
    return { gpu, cpu, dabCount: dabs.length, dirtyRect, floatMask: !pool.floatFallback };
  } finally {
    engine.dispose();
    pool.dispose();
  }
}

/**
 * Sets distinctive GL state, runs a stroke and reports which pieces of state the engine
 * changed (empty list = fully isolated).
 */
export function stateIsolation(): string[] {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const outside = pool.acquire('rgba16f', 4, 4);
  const sentinel = gl.createTexture();
  const buffer = gl.createBuffer();
  const vao = gl.createVertexArray();
  // Pool uploads rebind the framebuffer themselves, so the target exists before the state is set.
  const target = pool.upload(new Uint8ClampedArray(16 * 16 * 4), 16, 16);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, outside.framebuffer);
    gl.viewport(1, 2, 3, 4);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 1, 2, 3);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ZERO, gl.DST_ALPHA);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, sentinel);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.clearColor(0.25, 0.5, 0.75, 1);
    gl.colorMask(true, false, true, false);

    const engine = new BrushEngine(gl, pool);
    engine.beginStroke(target, defaultBrushParams());
    engine.addDabs([{ x: 8, y: 8, size: 6, flowAlpha: 1 }]);
    void engine.previewTexture;
    pool.release(engine.endStroke().texture);
    engine.dispose();

    const changed: string[] = [];
    const check = (name: string, ok: boolean): void => {
      if (!ok) changed.push(name);
    };
    check('framebuffer', gl.getParameter(gl.FRAMEBUFFER_BINDING) === outside.framebuffer);
    check('viewport', String(gl.getParameter(gl.VIEWPORT)) === '1,2,3,4');
    check('scissorTest', gl.isEnabled(gl.SCISSOR_TEST));
    check('scissor', String(gl.getParameter(gl.SCISSOR_BOX)) === '0,1,2,3');
    check('blend', gl.isEnabled(gl.BLEND));
    check('blendSrc', gl.getParameter(gl.BLEND_SRC_RGB) === gl.SRC_ALPHA);
    check('blendDstAlpha', gl.getParameter(gl.BLEND_DST_ALPHA) === gl.DST_ALPHA);
    check('activeTexture', gl.getParameter(gl.ACTIVE_TEXTURE) === gl.TEXTURE3);
    gl.activeTexture(gl.TEXTURE1);
    check('texture1', gl.getParameter(gl.TEXTURE_BINDING_2D) === sentinel);
    check('vao', gl.getParameter(gl.VERTEX_ARRAY_BINDING) === vao);
    check('arrayBuffer', gl.getParameter(gl.ARRAY_BUFFER_BINDING) === buffer);
    check('clearColor', String(gl.getParameter(gl.COLOR_CLEAR_VALUE)) === '0.25,0.5,0.75,1');
    check('colorMask', String(gl.getParameter(gl.COLOR_WRITEMASK)) === 'true,false,true,false');
    assertNoGlError(gl);
    return changed;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 0);
    gl.deleteTexture(sentinel);
    gl.deleteBuffer(buffer);
    gl.deleteVertexArray(vao);
    pool.dispose();
  }
}

function read(pool: TexturePool, texture: PooledTexture): Uint8Array | Uint8ClampedArray {
  return texture.format === 'r8' ? pool.readbackMask(texture) : pool.readback(texture);
}

function assertNoGlError(gl: WebGL2RenderingContext): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) {
    throw new Error(`GL error 0x${error.toString(16)}`);
  }
}
