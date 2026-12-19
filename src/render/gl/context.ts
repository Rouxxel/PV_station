// WebGL2 context creation, capability report and lost/restored handling.

/** What the current GL context can do; recomputed after a context restore. */
export interface GlCapabilities {
  webgl2: boolean;
  /** `EXT_color_buffer_float` is enabled, so `RGBA16F` textures are renderable. */
  floatRenderTargets: boolean;
  maxTextureSize: number;
  maxRenderbufferSize: number;
  /** Renderer string when the browser exposes one (informational only). */
  renderer?: string;
}

export interface GlContextOptions {
  /** Called when the browser drops the context. All GL objects are invalid from here on. */
  onLost?: () => void;
  /** Called after the browser restores the context; every GL resource must be recreated. */
  onRestored?: (caps: GlCapabilities) => void;
}

export interface GlContext {
  readonly gl: WebGL2RenderingContext;
  /** Capabilities of the live context (replaced on restore). */
  readonly caps: GlCapabilities;
  readonly canvas: HTMLCanvasElement;
  isLost(): boolean;
  /** Removes the lost/restored listeners. Does not destroy the canvas. */
  dispose(): void;
}

/** Thrown when the canvas cannot provide a WebGL2 context. */
export class WebGL2UnavailableError extends Error {
  override readonly name = 'WebGL2UnavailableError';

  constructor(message = 'WebGL2 is not available in this environment.') {
    super(message);
  }
}

/**
 * Premultiplied output, no MSAA, no preserved drawing buffer: the renderer redraws on demand
 * and keeps all document pixels in its own textures, never in the default framebuffer.
 */
export const CONTEXT_ATTRIBUTES: Readonly<WebGLContextAttributes> = Object.freeze({
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  antialias: false,
  alpha: true,
  depth: false,
  stencil: false,
});

export function createGlContext(
  canvas: HTMLCanvasElement,
  options: GlContextOptions = {},
): GlContext {
  const gl = canvas.getContext('webgl2', CONTEXT_ATTRIBUTES);
  if (!gl) {
    throw new WebGL2UnavailableError();
  }

  let caps = queryCapabilities(gl);
  let lost = false;

  const handleLost = (event: Event): void => {
    // Without preventDefault the browser never fires webglcontextrestored.
    event.preventDefault();
    lost = true;
    options.onLost?.();
  };
  const handleRestored = (): void => {
    lost = false;
    caps = queryCapabilities(gl);
    options.onRestored?.(caps);
  };

  canvas.addEventListener('webglcontextlost', handleLost);
  canvas.addEventListener('webglcontextrestored', handleRestored);

  return {
    gl,
    canvas,
    get caps() {
      return caps;
    },
    isLost: () => lost || gl.isContextLost(),
    dispose: () => {
      canvas.removeEventListener('webglcontextlost', handleLost);
      canvas.removeEventListener('webglcontextrestored', handleRestored);
    },
  };
}

/** Reads limits and enables the extensions the renderer relies on. */
export function queryCapabilities(gl: WebGL2RenderingContext): GlCapabilities {
  // getExtension both reports and enables the extension for this context.
  const floatRenderTargets = gl.getExtension('EXT_color_buffer_float') !== null;
  const renderer = gl.getParameter(gl.RENDERER) as unknown;
  const caps: GlCapabilities = {
    webgl2: true,
    floatRenderTargets,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
  };
  if (typeof renderer === 'string' && renderer.length > 0) {
    caps.renderer = renderer;
  }
  return caps;
}
