// GL probes for e2e/gpu/gl-basics.spec.ts. Every function takes and returns plain data so it can
// be called through page.evaluate.

import { createGlContext, type GlCapabilities, type GlContext } from '../../render/gl/context.ts';
import {
  createProgram,
  drawFullscreenTriangle,
  FULLSCREEN_VERTEX_SHADER,
  type ShaderStage,
  compileShader,
} from '../../render/gl/program.ts';
import { TexturePool, type Rect, type TextureFormat } from '../../render/gl/textures.ts';

let shared: GlContext | undefined;

/** One context per page: browsers cap the number of live WebGL contexts. */
function context(): GlContext {
  shared ??= createGlContext(document.createElement('canvas'));
  return shared;
}

export function capabilities(): GlCapabilities {
  return context().caps;
}

export interface RgbaRoundTrip {
  /** Format the texture was allocated with. */
  format: TextureFormat;
  floatFallback: boolean;
  pixels: number[];
}

/** Uploads straight RGBA8, reads it (or `rect` of it) back as straight RGBA8. */
export function roundTripRgba(
  pixels: number[],
  width: number,
  height: number,
  options: { format?: 'rgba8' | 'rgba16f'; forceRgba8?: boolean; rect?: Rect } = {},
): RgbaRoundTrip {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps, { forceRgba8: options.forceRgba8 ?? false });
  try {
    const texture = pool.upload(
      new Uint8ClampedArray(pixels),
      width,
      height,
      options.format ?? 'rgba16f',
    );
    const out = pool.readback(texture, options.rect);
    assertNoGlError(gl);
    return { format: texture.format, floatFallback: pool.floatFallback, pixels: Array.from(out) };
  } finally {
    pool.dispose();
  }
}

export function roundTripMask(values: number[], width: number, height: number, rect?: Rect) {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  try {
    const texture = pool.uploadMask(new Uint8Array(values), width, height);
    const out = pool.readbackMask(texture, rect);
    assertNoGlError(gl);
    return Array.from(out);
  } finally {
    pool.dispose();
  }
}

/** Released textures are handed out again for the same format and size. */
export function poolReuse(): { sameSize: boolean; otherSize: boolean; otherFormat: boolean } {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  try {
    const first = pool.acquire('rgba16f', 5, 3);
    pool.release(first);
    const again = pool.acquire('rgba16f', 5, 3);
    const otherSize = pool.acquire('rgba16f', 3, 5);
    const otherFormat = pool.acquire('r8', 5, 3);
    return {
      sameSize: again.texture === first.texture,
      otherSize: otherSize.texture === first.texture,
      otherFormat: otherFormat.texture === first.texture,
    };
  } finally {
    pool.dispose();
  }
}

/**
 * Renders a constant premultiplied colour into a texture with the fullscreen triangle and reads
 * it back as straight RGBA8.
 */
export function fillWithTriangle(
  premultipliedColor: [number, number, number, number],
  width: number,
  height: number,
): number[] {
  const { gl, caps } = context();
  const pool = new TexturePool(gl, caps);
  const program = createProgram(
    gl,
    FULLSCREEN_VERTEX_SHADER,
    `#version 300 es
precision highp float;
uniform vec4 u_color;
out vec4 outColor;
void main() { outColor = u_color; }
`,
  );
  try {
    const target = pool.acquire('rgba16f', width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, width, height);
    program.use();
    gl.uniform4fv(program.uniform('u_color'), premultipliedColor);
    drawFullscreenTriangle(gl);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out = pool.readback(target);
    assertNoGlError(gl);
    return Array.from(out);
  } finally {
    program.dispose();
    pool.dispose();
  }
}

/** Compiles `source` and returns the error name and message (or null when it compiles). */
export function compileErrorOf(
  stage: ShaderStage,
  source: string,
): { name: string; message: string } | null {
  const { gl } = context();
  try {
    gl.deleteShader(compileShader(gl, stage, source));
    return null;
  } catch (error) {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }
    throw error;
  }
}

/** Loses and restores a dedicated context, recording the callbacks that fired. */
export async function simulateContextLoss(): Promise<string[]> {
  const events: string[] = [];
  const canvas = document.createElement('canvas');
  let restored: () => void = () => undefined;
  const restoredPromise = new Promise<void>((resolve) => {
    restored = resolve;
  });
  let lost: () => void = () => undefined;
  const lostPromise = new Promise<void>((resolve) => {
    lost = resolve;
  });
  const ctx = createGlContext(canvas, {
    onLost: () => {
      events.push(`lost:${ctx.isLost()}`);
      lost();
    },
    onRestored: (caps) => {
      events.push(`restored:${ctx.isLost()}:${caps.webgl2}`);
      restored();
    },
  });
  const extension = ctx.gl.getExtension('WEBGL_lose_context');
  if (!extension) {
    throw new Error('WEBGL_lose_context is not available.');
  }
  extension.loseContext();
  await withTimeout(lostPromise, 'webglcontextlost');
  // Chrome ignores restoreContext() issued while the lost event is still being handled.
  await new Promise((resolve) => setTimeout(resolve, 0));
  extension.restoreContext();
  await withTimeout(restoredPromise, 'webglcontextrestored');
  ctx.dispose();
  extension.loseContext();
  return events;
}

function withTimeout(promise: Promise<void>, label: string, ms = 5000): Promise<void> {
  return Promise.race([
    promise,
    new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), ms),
    ),
  ]);
}

function assertNoGlError(gl: WebGL2RenderingContext): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) {
    throw new Error(`GL error 0x${error.toString(16)}`);
  }
}
