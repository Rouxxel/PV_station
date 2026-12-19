// GLSL ES 3.00 compile/link helpers, location caching and the fullscreen-triangle pass.

export type ShaderStage = 'vertex' | 'fragment';

/** Compile failure; the message names the stage and quotes the offending source lines. */
export class ShaderCompileError extends Error {
  override readonly name = 'ShaderCompileError';

  constructor(
    readonly stage: ShaderStage,
    readonly log: string,
    readonly excerpt: string,
  ) {
    super(`${stage} shader failed to compile:\n${log.trim()}\n${excerpt}`);
  }
}

export class ProgramLinkError extends Error {
  override readonly name = 'ProgramLinkError';

  constructor(readonly log: string) {
    super(`shader program failed to link:\n${log.trim()}`);
  }
}

/** A linked program with cached uniform and attribute locations. */
export interface Program {
  readonly program: WebGLProgram;
  use(): void;
  /** Uniform location, or null when the uniform does not exist or was optimised out. */
  uniform(name: string): WebGLUniformLocation | null;
  /** Attribute location, or -1 when the attribute does not exist or was optimised out. */
  attribute(name: string): number;
  dispose(): void;
}

const EXCERPT_CONTEXT_LINES = 1;
const MAX_UNLOCATED_EXCERPT_LINES = 20;

export function compileShader(
  gl: WebGL2RenderingContext,
  stage: ShaderStage,
  source: string,
): WebGLShader {
  const shader = gl.createShader(stage === 'vertex' ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER);
  if (!shader) {
    throw new ShaderCompileError(stage, 'createShader returned null (context lost?)', '');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    const log = gl.getShaderInfoLog(shader) ?? '';
    gl.deleteShader(shader);
    throw new ShaderCompileError(stage, log, formatSourceExcerpt(source, errorLines(log)));
  }
  return shader;
}

export function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
): Program {
  const vertex = compileShader(gl, 'vertex', vertexSource);
  let fragment: WebGLShader;
  try {
    fragment = compileShader(gl, 'fragment', fragmentSource);
  } catch (error) {
    gl.deleteShader(vertex);
    throw error;
  }

  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  // Shaders are no longer needed once the program is linked (or has failed to link).
  gl.detachShader(program, vertex);
  gl.detachShader(program, fragment);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    const log = gl.getProgramInfoLog(program) ?? '';
    gl.deleteProgram(program);
    throw new ProgramLinkError(log);
  }

  const uniforms = new Map<string, WebGLUniformLocation | null>();
  const attributes = new Map<string, number>();
  return {
    program,
    use: () => gl.useProgram(program),
    uniform: (name) => {
      if (!uniforms.has(name)) {
        uniforms.set(name, gl.getUniformLocation(program, name));
      }
      return uniforms.get(name) ?? null;
    },
    attribute: (name) => {
      let location = attributes.get(name);
      if (location === undefined) {
        location = gl.getAttribLocation(program, name);
        attributes.set(name, location);
      }
      return location;
    },
    dispose: () => {
      uniforms.clear();
      attributes.clear();
      gl.deleteProgram(program);
    },
  };
}

/** 1-based source line numbers referenced by a compiler log (`ERROR: 0:12: ...`). */
export function errorLines(log: string): number[] {
  const lines = new Set<number>();
  for (const match of log.matchAll(/(?:ERROR|WARNING):\s*\d+:(\d+):/g)) {
    const line = Number(match[1]);
    if (line > 0) {
      lines.add(line);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * Numbered source lines around each reported error, offending lines marked with `>`.
 * Without line numbers in the log, the start of the source is shown instead.
 */
export function formatSourceExcerpt(source: string, lines: readonly number[]): string {
  const sourceLines = source.split(/\r?\n/);
  const shown = new Set<number>();
  if (lines.length === 0) {
    for (let i = 1; i <= Math.min(sourceLines.length, MAX_UNLOCATED_EXCERPT_LINES); i++) {
      shown.add(i);
    }
  } else {
    for (const line of lines) {
      for (let i = line - EXCERPT_CONTEXT_LINES; i <= line + EXCERPT_CONTEXT_LINES; i++) {
        if (i >= 1 && i <= sourceLines.length) {
          shown.add(i);
        }
      }
    }
  }
  const width = String(sourceLines.length).length;
  const marked = new Set(lines);
  let previous = 0;
  const out: string[] = [];
  for (const i of [...shown].sort((a, b) => a - b)) {
    if (previous !== 0 && i !== previous + 1) {
      out.push('  ...');
    }
    const marker = marked.has(i) ? '>' : ' ';
    out.push(`${marker} ${String(i).padStart(width)} | ${sourceLines[i - 1] ?? ''}`);
    previous = i;
  }
  return out.join('\n');
}

/**
 * Vertex shader for a single triangle covering clip space, driven by gl_VertexID (no buffers).
 * `v_uv` runs 0..1 across the viewport; uv (0, 0) maps to texel row 0 of the target.
 */
export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = corner;
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

const emptyVertexArrays = new WeakMap<WebGL2RenderingContext, WebGLVertexArrayObject>();

/** Draws the fullscreen triangle with the currently bound program, framebuffer and viewport. */
export function drawFullscreenTriangle(gl: WebGL2RenderingContext): void {
  let vao = emptyVertexArrays.get(gl);
  if (!vao || !gl.isVertexArray(vao)) {
    vao = gl.createVertexArray();
    emptyVertexArrays.set(gl, vao);
  }
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindVertexArray(null);
}
