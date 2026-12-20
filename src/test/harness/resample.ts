// Resampling probes for e2e/gpu/resample.spec.ts. Every function takes and returns plain data so
// it can be called through page.evaluate; the CPU reference runs here too, so the spec compares
// both results in one assertion.

import {
  invertMat3,
  resample,
  resampleAlpha,
  rotateMap,
  scaleMap,
  type ResampleMethod,
} from '../../core/geometry/resample.ts';
import type { Mat3 } from '../../core/geometry/viewport.ts';
import { createGlContext, type GlContext } from '../../render/gl/context.ts';
import { TexturePool } from '../../render/gl/textures.ts';
import { Resampler } from '../../render/resampler.ts';

let shared: GlContext | undefined;

/** One context per page: browsers cap the number of live WebGL contexts. */
function context(): GlContext {
  shared ??= createGlContext(document.createElement('canvas'));
  return shared;
}

/** Deterministic LCG so fixtures are identical on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/**
 * Straight RGBA8 test image: smooth gradients with blocks of varied partial alpha, hard edges
 * and fully transparent areas (colour 0 there, as the premultiplied textures cannot keep it).
 */
export function fixture(width: number, height: number, seed: number): number[] {
  const next = random(seed);
  const alphas = [0, 255, 255, 40, 128, 200];
  const blockAlpha: number[] = [];
  const block = 5;
  const blocksX = Math.ceil(width / block);
  for (let i = 0; i < blocksX * Math.ceil(height / block); i++) {
    blockAlpha.push(alphas[Math.floor(next() * alphas.length)] ?? 255);
  }
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = blockAlpha[Math.floor(y / block) * blocksX + Math.floor(x / block)] ?? 255;
      if (alpha === 0) {
        pixels.push(0, 0, 0, 0);
        continue;
      }
      pixels.push(
        Math.round((255 * x) / Math.max(1, width - 1)),
        Math.round((255 * y) / Math.max(1, height - 1)),
        Math.floor(next() * 256),
        alpha,
      );
    }
  }
  return pixels;
}

export interface ResampleCase {
  kind: 'rgba8' | 'r8';
  width: number;
  height: number;
  seed: number;
  method: ResampleMethod;
  /** Uniform scale about the top-left corner (Image Size). */
  scale?: number;
  /** Rotation in degrees about the image centre, output the same size as the source. */
  rotate?: number;
}

export interface ResampleOutcome {
  gpu: number[];
  cpu: number[];
  dstW: number;
  dstH: number;
  floatTextures: boolean;
}

function caseGeometry(input: ResampleCase): { dstW: number; dstH: number; inverse: Mat3 } {
  const { width, height } = input;
  if (input.rotate !== undefined) {
    const centre = { x: width / 2, y: height / 2 };
    return { dstW: width, dstH: height, inverse: invertMat3(rotateMap(input.rotate, centre)) };
  }
  const scale = input.scale ?? 1;
  const dstW = Math.max(1, Math.round(width * scale));
  const dstH = Math.max(1, Math.round(height * scale));
  // Exact per-axis factors, as Image Size uses for its rounded output size.
  return { dstW, dstH, inverse: invertMat3(scaleMap(dstW / width, dstH / height)) };
}

/** Resamples the same fixture on the GPU and with the CPU reference. */
export function compareCase(input: ResampleCase): ResampleOutcome {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const resampler = new Resampler(gl, pool);
  const { width, height, method } = input;
  const { dstW, dstH, inverse } = caseGeometry(input);
  const rgba = new Uint8ClampedArray(fixture(width, height, input.seed));
  try {
    if (input.kind === 'r8') {
      const mask = new Uint8Array(width * height);
      for (let i = 0; i < mask.length; i++) mask[i] = rgba[i * 4 + 3] ?? 0;
      const gpu = resampler.resampleAlpha(mask, width, height, dstW, dstH, inverse, method);
      const cpu = resampleAlpha(mask, width, height, dstW, dstH, inverse, method);
      assertNoGlError(gl);
      return {
        gpu: Array.from(gpu),
        cpu: Array.from(cpu),
        dstW,
        dstH,
        floatTextures: !pool.floatFallback,
      };
    }
    const gpu = resampler.resample(rgba, width, height, dstW, dstH, inverse, method);
    const cpu = resample(rgba, width, height, dstW, dstH, inverse, method);
    assertNoGlError(gl);
    return {
      gpu: Array.from(gpu),
      cpu: Array.from(cpu),
      dstW,
      dstH,
      floatTextures: !pool.floatFallback,
    };
  } finally {
    resampler.dispose();
    pool.dispose();
  }
}

/**
 * Sets distinctive GL state, runs a resample and reports which pieces of state the resampler
 * changed (empty list = fully isolated).
 */
export function stateIsolation(): string[] {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const resampler = new Resampler(gl, pool);
  const outside = pool.acquire('rgba16f', 4, 4);
  const sentinel = gl.createTexture();
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, outside.framebuffer);
    gl.viewport(1, 2, 3, 4);
    gl.enable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sentinel);
    gl.activeTexture(gl.TEXTURE3);
    resampler.resample(
      new Uint8ClampedArray(fixture(8, 8, 1)),
      8,
      8,
      5,
      5,
      scaleMap(1.6),
      'bicubic',
    );
    const changed: string[] = [];
    if (gl.getParameter(gl.FRAMEBUFFER_BINDING) !== outside.framebuffer)
      changed.push('framebuffer');
    if (Array.from(gl.getParameter(gl.VIEWPORT) as Int32Array).join() !== '1,2,3,4') {
      changed.push('viewport');
    }
    if (!gl.isEnabled(gl.SCISSOR_TEST)) changed.push('scissor');
    if (!gl.isEnabled(gl.BLEND)) changed.push('blend');
    if (gl.getParameter(gl.ACTIVE_TEXTURE) !== gl.TEXTURE3) changed.push('activeTexture');
    gl.activeTexture(gl.TEXTURE0);
    if (gl.getParameter(gl.TEXTURE_BINDING_2D) !== sentinel) changed.push('texture unit 0');
    assertNoGlError(gl);
    return changed;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteTexture(sentinel);
    resampler.dispose();
    pool.dispose();
  }
}

function assertNoGlError(gl: WebGL2RenderingContext): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error(`GL error 0x${error.toString(16)}`);
}
