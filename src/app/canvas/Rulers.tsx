// Top and left rulers: one 2D canvas each, in document pixels, following the active document's
// viewport. Zero sits on the document origin; tick density adapts to the zoom. A hairline marks
// the pointer position while it is over the canvas. A primary drag that starts on a ruler pulls a
// new guide out of it (top ruler: horizontal guide, left ruler: vertical guide; see `Guides.tsx`).

import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import type { Viewport } from '../../core/geometry/viewport';
import { useAppStore } from '../../state/store';
import { Guides, startGuideDrag } from './Guides';
import { useViewport } from './viewportState';
import './Rulers.css';

export type RulerOrientation = 'top' | 'left';

/** Minimum on-screen distance between labelled (major) ticks, in CSS px. */
const MIN_MAJOR_SPACING = 50;
/** Minimum on-screen distance between minor ticks, in CSS px. */
const MIN_MINOR_SPACING = 5;
/** Tick lengths across the ruler, in CSS px (the ruler is 16 px deep). */
const MID_TICK = 8;
const MINOR_TICK = 4;
/** Label offset from its tick along the ruler, and its baseline across it, in CSS px. */
const LABEL_GAP = 3;
const LABEL_BASELINE = 11;
/** Label type: `--type-micro` (9 px mono, weight 500, 0.10em tracking). */
const LABEL_SIZE = 9;
const LABEL_TRACKING = 0.1;

export interface RulerScale {
  /** Document px between labelled ticks (1, 2 or 5 × 10ⁿ, at least 1). */
  major: number;
  /** Minor ticks per major step (1 when there is no room for subdivisions). */
  subdivisions: number;
}

/**
 * The tick scale for `cssPerDocPx` on-screen CSS px per document px: the smallest "nice" major
 * step at least `MIN_MAJOR_SPACING` apart, split into the most whole-pixel subdivisions that
 * stay at least `MIN_MINOR_SPACING` apart.
 */
export function rulerScale(cssPerDocPx: number): RulerScale {
  let major = 1;
  for (let exponent = 0; exponent < 12; exponent++) {
    const decade = 10 ** exponent;
    const found = [1, 2, 5].find((m) => m * decade * cssPerDocPx >= MIN_MAJOR_SPACING);
    if (found !== undefined) {
      major = found * decade;
      break;
    }
    major = 10 * decade;
  }
  const candidates = String(major).startsWith('2') ? [4, 2] : [10, 5, 2];
  const subdivisions =
    candidates.find((n) => major % n === 0 && (major / n) * cssPerDocPx >= MIN_MINOR_SPACING) ?? 1;
  return { major, subdivisions };
}

/** Ruler label for a document coordinate; negatives use U+2212 (AESTHETICS §3.3). */
export function rulerLabel(value: number): string {
  return value < 0 ? `\u2212${-value}` : String(value);
}

interface RulerColors {
  tick: string;
  label: string;
  marker: string;
  font: string;
}

function readColors(element: Element): RulerColors {
  const style = getComputedStyle(element);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    tick: read('--hairline-strong', '#4a4a47'),
    label: read('--text-2', '#a3a19b'),
    marker: read('--text-1', '#e8e6e1'),
    font: read('--font-mono', 'monospace'),
  };
}

/** Backing-store size along one axis (same rule as the document canvas). */
function deviceSize(
  css: number,
  dpr: number,
  entry: ResizeObserverEntry,
  axis: 'inlineSize' | 'blockSize',
): number {
  const estimate = Math.round(css * dpr);
  const exact = entry.devicePixelContentBoxSize?.[0]?.[axis];
  return exact !== undefined && Math.abs(exact - estimate) <= 1 ? exact : estimate;
}

interface DrawInput {
  canvas: HTMLCanvasElement;
  orientation: RulerOrientation;
  viewport: Viewport | undefined;
  /** The document canvas element the viewport refers to. */
  surface: Element | null;
  colors: RulerColors;
  /** Pointer position in client CSS px, or null when it is not over the canvas. */
  pointer: { x: number; y: number } | null;
}

function drawRuler({ canvas, orientation, viewport, surface, colors, pointer }: DrawInput): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!viewport || !surface || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;

  const top = orientation === 'top';
  const rulerRect = canvas.getBoundingClientRect();
  const surfaceRect = surface.getBoundingClientRect();
  // Device px per CSS px of this ruler's backing store.
  const dpr = canvas.width / canvas.clientWidth;
  const length = top ? canvas.width : canvas.height;
  const depth = top ? canvas.height : canvas.width;
  const line = Math.max(1, Math.round(dpr));

  // Document coordinate d sits at ruler device px `origin + d × scale` along the ruler.
  const vdpr = viewport.devicePixelRatio;
  const offsetCss = top ? surfaceRect.left - rulerRect.left : surfaceRect.top - rulerRect.top;
  const pan = top ? viewport.panX : viewport.panY;
  const origin = (offsetCss + pan / vdpr) * dpr;
  const scale = (viewport.zoom / vdpr) * dpr;
  const { major, subdivisions } = rulerScale(viewport.zoom / vdpr);
  const minor = major / subdivisions;

  // Draws a tick of `size` device px across the ruler, from its canvas-side edge.
  const tick = (position: number, size: number) => {
    const p = Math.round(position);
    if (top) ctx.fillRect(p, depth - size, line, size);
    else ctx.fillRect(depth - size, p, size, line);
  };

  ctx.fillStyle = colors.tick;
  const first = Math.floor(-origin / scale / minor) - 1;
  const last = Math.ceil((length - origin) / scale / minor) + 1;
  const majors: number[] = [];
  for (let i = first; i <= last; i++) {
    const position = origin + i * minor * scale;
    if (i % subdivisions === 0) {
      tick(position, depth);
      majors.push(i * minor);
    } else if (subdivisions % 2 === 0 && i % (subdivisions / 2) === 0) {
      tick(position, Math.round(MID_TICK * dpr));
    } else {
      tick(position, Math.round(MINOR_TICK * dpr));
    }
  }

  ctx.fillStyle = colors.label;
  ctx.font = `500 ${LABEL_SIZE * dpr}px ${colors.font}`;
  ctx.letterSpacing = `${LABEL_TRACKING * LABEL_SIZE * dpr}px`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const value of majors) {
    const position = Math.round(origin + value * scale) + Math.round(LABEL_GAP * dpr);
    const baseline = Math.round(LABEL_BASELINE * dpr);
    if (top) {
      ctx.fillText(rulerLabel(value), position, baseline);
    } else {
      // Rotated a quarter turn counter-clockwise: reads bottom to top, set below its tick.
      const text = rulerLabel(value);
      const width = ctx.measureText(text).width;
      ctx.save();
      ctx.translate(baseline, position + width);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(text, 0, 0);
      ctx.restore();
    }
  }

  if (pointer) {
    const along = top ? pointer.x - rulerRect.left : pointer.y - rulerRect.top;
    const p = Math.floor(along * dpr);
    if (p >= 0 && p < length) {
      ctx.fillStyle = colors.marker;
      if (top) ctx.fillRect(p, 0, line, depth);
      else ctx.fillRect(0, p, depth, line);
    }
  }
}

/** A 16px ruler along the top or left edge of the canvas, in document pixels. */
export function Rulers({ orientation }: { orientation: RulerOrientation }) {
  const visible = useAppStore((state) => state.ui.rulers);
  const docId = useAppStore((state) => state.activeDocumentId);
  const theme = useAppStore((state) => state.ui.theme);
  const viewport = useViewport(docId);
  const sectionRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Latest inputs for the frame callback, so the listeners below never need re-binding.
  const latest = useRef({ viewport, theme, colors: null as RulerColors | null });
  const requestDraw = useRef<() => void>(() => {});

  useEffect(() => {
    latest.current.viewport = viewport;
    if (latest.current.theme !== theme) {
      latest.current.theme = theme;
      latest.current.colors = null;
    }
    requestDraw.current();
  }, [viewport, theme]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const section = sectionRef.current;
    if (!visible || !canvas || !section) return;
    const surface = section.parentElement?.querySelector('[data-slot="canvas-surface"]') ?? null;
    const pasteboard = section.parentElement?.querySelector('[data-slot="canvas"]') ?? null;
    let pointer: { x: number; y: number } | null = null;
    let frame = 0;

    const draw = () => {
      frame = 0;
      const state = latest.current;
      state.colors ??= readColors(section);
      drawRuler({
        canvas,
        orientation,
        viewport: state.viewport,
        surface,
        colors: state.colors,
        pointer,
      });
    };
    const request = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    requestDraw.current = request;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const dpr = window.devicePixelRatio || 1;
      const width = deviceSize(entry.contentRect.width, dpr, entry, 'inlineSize');
      const height = deviceSize(entry.contentRect.height, dpr, entry, 'blockSize');
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      draw();
    });
    try {
      observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      observer.observe(canvas);
    }

    const onMove = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
      request();
    };
    const onLeave = () => {
      pointer = null;
      request();
    };
    pasteboard?.addEventListener('pointermove', onMove as EventListener);
    pasteboard?.addEventListener('pointerleave', onLeave);
    // Labels are drawn with the UI mono face: redraw once web fonts have loaded.
    document.fonts.addEventListener('loadingdone', request);
    void document.fonts.ready.then(request);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      requestDraw.current = () => {};
      observer.disconnect();
      pasteboard?.removeEventListener('pointermove', onMove as EventListener);
      pasteboard?.removeEventListener('pointerleave', onLeave);
      document.fonts.removeEventListener('loadingdone', request);
    };
  }, [visible, orientation]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !visible) return;
    const started = startGuideDrag({
      axis: orientation === 'top' ? 'y' : 'x',
      guideId: null,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      captureTarget: event.currentTarget,
    });
    if (started) event.preventDefault();
  };

  return (
    <section
      ref={sectionRef}
      className={`slot slot--ruler slot--ruler-${orientation}`}
      data-slot={`ruler-${orientation}`}
      data-visible={visible ? 'true' : 'false'}
      aria-label={orientation === 'top' ? 'Horizontal ruler' : 'Vertical ruler'}
      onPointerDown={onPointerDown}
    >
      {visible ? (
        <canvas
          ref={canvasRef}
          className="ruler__canvas"
          data-slot={`ruler-${orientation}-surface`}
        />
      ) : null}
      {/* Guide interaction is canvas-wide: mounted once, with the top ruler (always rendered). */}
      {orientation === 'top' ? <Guides /> : null}
    </section>
  );
}
