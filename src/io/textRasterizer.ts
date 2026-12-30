import '@fontsource-variable/space-grotesk';
import { MAX_DOCUMENT_SIZE } from '../core/document/ops';
import type { TextColor, TextLayerData } from '../core/document/types';

export const TEXT_FALLBACK_FAMILY = 'Space Grotesk Variable';

export interface TextLineLayout {
  text: string;
  /** Positions in bitmap pixels, measured from its top left. */
  x: number;
  baseline: number;
  width: number;
}

export interface TextRaster {
  width: number;
  height: number;
  /** Straight RGBA8, in row order from the top left. */
  pixels: Uint8ClampedArray;
  layout: {
    fontFamily: string;
    lines: TextLineLayout[];
  };
}

const FONT_SAMPLE = 'MWil09@';
const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
]);

function quoteFamily(family: string): string {
  return '"' + CSS.escape(family) + '"';
}

/** FontFaceSet reports loaded web fonts, but does not report availability of local fonts. */
function hasLocalFamily(ctx: CanvasRenderingContext2D, family: string): boolean {
  return ['monospace', 'serif'].some((generic) => {
    ctx.font = '32px ' + generic;
    const width = ctx.measureText(FONT_SAMPLE).width;
    ctx.font = '32px ' + family + ', ' + generic;
    return ctx.measureText(FONT_SAMPLE).width !== width;
  });
}

async function resolveRequestedFamily(
  ctx: CanvasRenderingContext2D,
  fonts: FontFaceSet,
  request: Pick<TextLayerData, 'text' | 'fontFamily' | 'fontSize'>,
  signal?: AbortSignal,
): Promise<string | null> {
  const family = request.fontFamily.trim();
  const generic = family.toLowerCase();
  if (GENERIC_FAMILIES.has(generic)) return generic;
  const requested = quoteFamily(family);
  // Include the metrics probe so the Latin subset loads for empty text and other scripts too.
  const sample = FONT_SAMPLE + request.text;
  const font = request.fontSize + 'px ';
  let faces: FontFace[] | undefined;
  try {
    faces = await fonts.load(font + requested, sample);
  } catch {
    // An unavailable or failed web font can use the packaged face.
  }
  signal?.throwIfAborted();
  if (faces && (faces.length > 0 || hasLocalFamily(ctx, requested))) {
    return family;
  }
  return null;
}

/** Check availability with font metrics alone, without laying out or drawing the layer. */
export async function isTextFontAvailable(
  fontFamily: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return false;
  const family = await resolveRequestedFamily(
    ctx,
    document.fonts,
    { text: '', fontFamily, fontSize: 32 },
    signal,
  );
  return family !== null;
}

async function resolveFamily(
  ctx: CanvasRenderingContext2D,
  fonts: FontFaceSet,
  request: TextLayerData,
  signal?: AbortSignal,
): Promise<string> {
  const requested = await resolveRequestedFamily(ctx, fonts, request, signal);
  if (requested) return requested;
  const fallback = quoteFamily(TEXT_FALLBACK_FAMILY);
  const fallbackFaces = await fonts.load(
    request.fontSize + 'px ' + fallback,
    FONT_SAMPLE + request.text,
  );
  if (fallbackFaces.length === 0) throw new Error('The packaged text font is unavailable');
  return TEXT_FALLBACK_FAMILY;
}

function isTextColor(color: TextColor): boolean {
  return (
    color.length === 4 &&
    color.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)
  );
}

function cssColor([r, g, b, a]: TextColor): string {
  return `rgba(${r}, ${g}, ${b}, ${a / 255})`;
}

/** Render editable text using the local font set and the packaged fallback; never modifies the source. */
export async function rasterizeText(
  request: TextLayerData,
  signal?: AbortSignal,
): Promise<TextRaster> {
  signal?.throwIfAborted();
  const padding = request.background?.padding ?? 0;
  const align = { left: 0, center: 0.5, right: 1 }[request.alignment];
  if (
    !Number.isFinite(align) ||
    !isTextColor(request.color) ||
    (request.background && !isTextColor(request.background.color)) ||
    !request.fontFamily.trim() ||
    !Number.isFinite(request.fontSize) ||
    request.fontSize < 1 ||
    request.fontSize > MAX_DOCUMENT_SIZE ||
    !Number.isFinite(padding) ||
    padding < 0 ||
    padding > MAX_DOCUMENT_SIZE
  ) {
    throw new RangeError('Invalid text style');
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable');
  const fontFamily = await resolveFamily(ctx, document.fonts, request, signal);
  signal?.throwIfAborted();
  const family = GENERIC_FAMILIES.has(fontFamily) ? fontFamily : quoteFamily(fontFamily);
  const font = request.fontSize + 'px ' + family + ', sans-serif';

  ctx.font = font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const metrics = ctx.measureText(FONT_SAMPLE);
  const textLines = request.text.split(/\r\n|[\r\n\u2028\u2029]/);
  const measured = [];
  let ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent;
  let descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent;
  let contentWidth = 0;
  let overhangLeft = 0;
  let overhangRight = 0;
  for (const text of textLines) {
    const line = ctx.measureText(text);
    measured.push({ text, width: line.width });
    contentWidth = Math.max(contentWidth, line.width);
    overhangLeft = Math.max(overhangLeft, line.actualBoundingBoxLeft);
    overhangRight = Math.max(overhangRight, line.actualBoundingBoxRight - line.width);
    ascent = Math.max(ascent, line.actualBoundingBoxAscent);
    descent = Math.max(descent, line.actualBoundingBoxDescent);
  }
  const lineHeight = Math.ceil(Math.max(request.fontSize * 1.2, ascent + descent));
  const width = Math.max(1, Math.ceil(contentWidth + overhangLeft + overhangRight + 2 * padding));
  const height = Math.ceil(lineHeight * measured.length + 2 * padding);
  if (width > MAX_DOCUMENT_SIZE || height > MAX_DOCUMENT_SIZE) {
    throw new RangeError('Rendered text exceeds the maximum layer dimensions');
  }
  const lines = measured.map(({ text, width }, index) => ({
    text,
    width,
    x: padding + overhangLeft + (contentWidth - width) * align,
    baseline: padding + ascent + index * lineHeight,
  }));

  // Resizing clears the drawing state.
  canvas.width = width;
  canvas.height = height;
  ctx.font = font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  if (request.background) {
    ctx.fillStyle = cssColor(request.background.color);
    ctx.fillRect(0, 0, width, height);
  }
  ctx.fillStyle = cssColor(request.color);
  for (const { text, x, baseline } of lines) ctx.fillText(text, x, baseline);
  return {
    width,
    height,
    pixels: ctx.getImageData(0, 0, width, height).data,
    layout: { fontFamily, lines },
  };
}
