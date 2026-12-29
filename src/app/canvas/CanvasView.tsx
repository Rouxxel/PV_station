// The document view: one WebGL canvas on the neutral pasteboard. CanvasView owns the Renderer,
// keeps the canvas backing store at device-pixel resolution, routes pointer and wheel input to
// the tools and draws on demand (at most once per animation frame, only when something changed).

import { useEffect, useRef } from 'react';
import {
  createViewport,
  panBy,
  setCanvasSize,
  zoomIn,
  zoomOut,
  type Viewport,
} from '../../core/geometry/viewport';
import { setTransformOverlay } from '../../render/passes/transform.pass';
import { Renderer } from '../../render/renderer';
import { adjustmentPreviewStore } from '../../state/actions/adjustments';
import { commit } from '../../state/actions/history';
import { maskViewBuffer, subscribeMaskUi } from '../../state/actions/masks';
import { commitMove, isFloating } from '../../state/actions/move';
import { quickMaskBuffer } from '../../state/actions/selection';
import {
  subscribeTransform,
  transformOverlay,
  transformPreview,
  TRANSFORM_TOOL_ID,
} from '../../state/actions/transform';
import { getAppStore, useAppStore, type AppStore } from '../../state/store';
import { PAINT_TOOL_IDS, stepBrushSize } from '../../tools/brush';
import { tool as handTool } from '../../tools/hand';
import { toToolPointers } from '../../tools/input';
import { getTool, getToolOptions, setToolOption } from '../../tools/registry';
import type { StrokeRenderer, Tool, ToolContext, ToolRenderer } from '../../tools/types';
import { isMacPlatform, registerShortcutSource, type ShortcutBinding } from '../shortcuts';
import { CursorPreview } from './cursorPreview';
import {
  getViewport,
  openingViewport,
  pruneViewports,
  setViewport,
  viewportStore,
} from './viewportState';

/** Dev-only probe for end-to-end tests: draw now (same task) and read the canvas back. */
export interface CanvasViewProbe {
  readonly canvas: HTMLCanvasElement;
  /** Draws a pending frame synchronously; returns true when something was drawn. */
  flush(): boolean;
}

declare global {
  interface Window {
    __pvCanvas?: CanvasViewProbe;
  }
}

/** Wheel distance (px) that counts as one zoom step; a mouse notch is 100 px in Chromium. */
const WHEEL_STEP_PX = 100;
const LINE_PX = 16;

function wheelPixels(delta: number, mode: number, pagePx: number): number {
  if (mode === 1) return delta * LINE_PX;
  if (mode === 2) return delta * pagePx;
  return delta;
}

/** Active tools that keep Ctrl (Cmd)-drag to themselves instead of the temporary Move. */
const NO_TEMPORARY_MOVE = new Set(['move', 'hand', 'zoom', TRANSFORM_TOOL_ID]);

const MAC_PLATFORM = isMacPlatform();

/** The modifier that turns a drag into the temporary Move: Ctrl, Cmd (Meta) on macOS. */
function moveModifier(event: KeyboardEvent | PointerEvent): boolean {
  return MAC_PLATFORM ? event.metaKey : event.ctrlKey;
}

function isMoveModifierKey(key: string): boolean {
  return key === (isMacPlatform() ? 'Meta' : 'Control');
}

/** Keydowns with these targets may turn Space into the temporary Hand. */
function spaceTargetAllowed(target: EventTarget | null, canvas: HTMLCanvasElement): boolean {
  return target === canvas || target === document.body || target === document.documentElement;
}

/** Whether a field that takes typed text (or a select) has focus: tools never see its keys. */
function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'radio', 'range', 'color', 'submit', 'reset', 'file'].includes(
      target.type,
    );
  }
  return false;
}

/** Keydowns with these targets go to the active tool: the canvas area or the bare document. */
function toolKeyTargetAllowed(target: EventTarget | null, host: HTMLElement): boolean {
  if (target === document.body || target === document.documentElement) return true;
  return target instanceof Node && host.contains(target) && !isTextField(target);
}

/**
 * Backing-store size along one axis: the exact device-pixel box when the browser reports one
 * that matches the ratio (emulated ratios may report CSS sizes there), else CSS size × ratio.
 */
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

interface Gesture {
  tool: Tool;
  pointerId: number;
}

/** `[` / `]`: step the active paint tool's size (claimed, but inert, for other tools). */
function brushSizeShortcuts(store: AppStore): ShortcutBinding[] {
  const isPaintTool = () => PAINT_TOOL_IDS.includes(store.getState().activeToolId);
  const step = (direction: 1 | -1) => () => {
    const id = store.getState().activeToolId;
    const size = Number(getToolOptions(id, store).size);
    setToolOption(id, 'size', stepBrushSize(size, direction), store);
  };
  return [
    { id: 'brush.size-down', keys: '[', context: 'canvas', enabled: isPaintTool, run: step(-1) },
    { id: 'brush.size-up', keys: ']', context: 'canvas', enabled: isPaintTool, run: step(1) },
  ];
}

/** The non-React part of the view: renderer, sizing, input and frame scheduling. */
class CanvasController {
  private readonly renderer: Renderer | null;
  private readonly cursorPreview: CursorPreview;
  /** Stroke sessions for tools: the renderer's, plus a frame request per change. */
  private readonly strokes: ToolRenderer;
  private readonly cleanups: (() => void)[] = [];
  private frame = 0;
  private deviceWidth = 0;
  private deviceHeight = 0;
  private dpr = window.devicePixelRatio || 1;
  private gesture: Gesture | null = null;
  private spaceHeld = false;
  /** Ctrl (Cmd) held: a drag goes to the temporary Move instead of the active tool. */
  private moveModifierHeld = false;
  /** A float lifted by the temporary Move, committed once the modifier is released. */
  private temporaryFloat = false;
  private wheelAccumulator = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly host: HTMLElement,
    private readonly store: AppStore,
  ) {
    let renderer: Renderer | null = new Renderer();
    try {
      renderer.attach(canvas);
    } catch (error) {
      // No WebGL2: the view still pans and zooms, it just cannot draw (the status bar says so).
      console.error(error);
      renderer = null;
    }
    this.renderer = renderer;
    this.strokes = renderer ? this.strokeApi(renderer) : {};
    this.cursorPreview = new CursorPreview(host, canvas, store);
    this.cleanups.push(registerShortcutSource(() => brushSizeShortcuts(this.store)));
    this.observeSize();
    this.watchDevicePixelRatio();
    this.listen();
    this.subscribe();
    this.updateCursor();
  }

  dispose(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.cursorPreview.dispose();
    this.renderer?.dispose();
  }

  /** Draws now if anything changed. */
  flush(): boolean {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    return this.draw();
  }

  private requestFrame(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  /**
   * Stroke sessions that start on the current store contents and draw on the next frame after
   * every change (PRD §4: painted pixels appear no later than the frame after the event).
   */
  private strokeApi(renderer: Renderer): StrokeRenderer {
    return {
      beginStroke: (bufferId, params) => {
        renderer.setQuickMask(quickMaskBuffer(this.store));
        renderer.setDocument(this.active().doc, this.store.getState().bufferStore);
        return renderer.beginStroke(bufferId, params);
      },
      addStrokeDabs: (dabs) => {
        renderer.addStrokeDabs(dabs);
        this.requestFrame();
      },
      endStroke: () => {
        const result = renderer.endStroke();
        this.requestFrame();
        return result;
      },
      cancelStroke: () => {
        renderer.cancelStroke();
        this.requestFrame();
      },
    };
  }

  private draw(): boolean {
    const renderer = this.renderer;
    if (!renderer) return false;
    const { id, doc, viewport } = this.active();
    const adjustmentPreview = adjustmentPreviewStore.getState().preview;
    renderer.setAdjustmentPreview(adjustmentPreview?.docId === id ? adjustmentPreview : null);
    renderer.setQuickMask(quickMaskBuffer(this.store));
    renderer.setDocument(doc, this.store.getState().bufferStore);
    renderer.setMaskView(maskViewBuffer(this.store));
    // Free Transform: the session's live preview replaces its layer, the box goes on top.
    renderer.setTransformPreview(transformPreview(this.store));
    setTransformOverlay(transformOverlay(this.store));
    renderer.setViewport(viewport ?? this.blankViewport());
    try {
      return renderer.render();
    } catch (error) {
      console.error(error);
      return false;
    }
  }

  private blankViewport(): Viewport {
    return createViewport({
      canvasWidth: this.deviceWidth,
      canvasHeight: this.deviceHeight,
      devicePixelRatio: this.dpr,
    });
  }

  private active() {
    const state = this.store.getState();
    const id = state.activeDocumentId;
    const entry = id === null ? undefined : state.documents[id];
    if (id === null || !entry) return { id: null, doc: null, viewport: undefined } as const;
    return { id, doc: entry.doc, viewport: getViewport(id) } as const;
  }

  /**
   * Brings the active document's viewport in line with the canvas: opens it fitted on first
   * show, otherwise adopts the current canvas size (keeping the view centre) and pixel ratio.
   */
  private syncViewport(): void {
    const { id, doc, viewport } = this.active();
    if (id === null || this.deviceWidth === 0 || this.deviceHeight === 0) return;
    const { deviceWidth: width, deviceHeight: height, dpr } = this;
    if (!viewport) {
      const base = createViewport({
        canvasWidth: width,
        canvasHeight: height,
        devicePixelRatio: dpr,
      });
      setViewport(id, openingViewport(base, doc));
      return;
    }
    let next = viewport;
    if (next.devicePixelRatio !== dpr) {
      const ratio = dpr / next.devicePixelRatio;
      next = createViewport({
        zoom: next.zoom,
        panX: next.panX * ratio,
        panY: next.panY * ratio,
        canvasWidth: next.canvasWidth * ratio,
        canvasHeight: next.canvasHeight * ratio,
        devicePixelRatio: dpr,
      });
    }
    if (next.canvasWidth !== width || next.canvasHeight !== height) {
      next = setCanvasSize(next, width, height);
    }
    if (next !== viewport) setViewport(id, next);
  }

  private observeSize(): void {
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      this.dpr = window.devicePixelRatio || 1;
      this.deviceWidth = deviceSize(entry.contentRect.width, this.dpr, entry, 'inlineSize');
      this.deviceHeight = deviceSize(entry.contentRect.height, this.dpr, entry, 'blockSize');
      this.syncViewport();
      this.requestFrame();
      this.cursorPreview.refresh();
    });
    try {
      observer.observe(this.canvas, { box: 'device-pixel-content-box' });
    } catch {
      observer.observe(this.canvas);
    }
    this.cleanups.push(() => observer.disconnect());
  }

  /** Re-arms a `resolution` media query for the current ratio; it fires when the ratio changes. */
  private watchDevicePixelRatio(): void {
    let query: MediaQueryList | null = null;
    const onChange = () => {
      arm();
      this.dpr = window.devicePixelRatio || 1;
      this.syncViewport();
      this.requestFrame();
    };
    const arm = () => {
      query?.removeEventListener('change', onChange);
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      query.addEventListener('change', onChange);
    };
    arm();
    this.cleanups.push(() => query?.removeEventListener('change', onChange));
  }

  private subscribe(): void {
    this.cleanups.push(
      this.store.subscribe((state, previous) => {
        if (state.documents !== previous.documents) pruneViewports(Object.keys(state.documents));
        if (state.activeDocumentId !== previous.activeDocumentId) this.syncViewport();
        const id = state.activeDocumentId;
        if (
          id !== previous.activeDocumentId ||
          (id !== null && state.documents[id] !== previous.documents[id]) ||
          state.bufferStore !== previous.bufferStore
        ) {
          this.requestFrame();
          this.cursorPreview.refresh();
        }
        if (state.toolOptions[state.activeToolId] !== previous.toolOptions[state.activeToolId]) {
          this.cursorPreview.refresh();
        }
        if (
          state.activeToolId !== previous.activeToolId ||
          state.activeDocumentId !== previous.activeDocumentId ||
          state.dialog !== previous.dialog
        ) {
          this.updateCursor();
        }
      }),
      subscribeMaskUi(() => this.requestFrame()),
      subscribeTransform(() => this.requestFrame()),
      adjustmentPreviewStore.subscribe((state, previous) => {
        if (state.preview !== previous.preview) this.requestFrame();
      }),
      this.renderer?.subscribePasses(() => this.requestFrame()) ?? (() => {}),
      viewportStore.subscribe((state, previous) => {
        const id = this.store.getState().activeDocumentId;
        if (id !== null && state.viewports[id] !== previous.viewports[id]) {
          this.requestFrame();
          this.cursorPreview.refresh();
        }
      }),
    );
  }

  private updateCursor(): void {
    let cursor = 'default';
    let previewTool: string | undefined;
    const state = this.store.getState();
    if (this.active().doc) {
      if (this.gesture?.tool === handTool) cursor = 'grabbing';
      else if (this.spaceHeld) cursor = 'grab';
      else if (this.gesture?.tool.id === 'move' || this.temporaryMoveArmed()) cursor = 'move';
      else {
        const tool = getTool(state.activeToolId);
        cursor = tool?.cursor ?? 'default';
        if (state.dialog === null) previewTool = tool?.id;
      }
    }
    this.canvas.style.cursor = cursor;
    this.cursorPreview.setTool(previewTool);
  }

  private toolContext(tool: Tool): ToolContext | null {
    const { id, doc, viewport } = this.active();
    if (id === null || !viewport) return null;
    const state = this.store.getState();
    return {
      doc,
      viewport,
      view: {
        get viewport() {
          return getViewport(id) ?? viewport;
        },
        setViewport: (next) => setViewport(id, next),
      },
      renderer: this.strokes,
      colors: state.colors,
      options: getToolOptions(tool.id, this.store),
      actions: { store: this.store, commit: (command) => commit(command, this.store) },
    };
  }

  private on<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, listener, options);
    this.cleanups.push(() => target.removeEventListener(type, listener, options));
  }

  private onWindow<K extends keyof WindowEventMap>(
    type: K,
    listener: (event: WindowEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    window.addEventListener(type, listener, options);
    this.cleanups.push(() => window.removeEventListener(type, listener, options));
  }

  private listen(): void {
    this.on(this.canvas, 'pointerenter', (event) => {
      if (!this.gesture || this.gesture.pointerId === event.pointerId)
        this.cursorPreview.track(event);
    });
    this.on(this.canvas, 'pointerleave', (event) => {
      if (!this.gesture || this.gesture.pointerId === event.pointerId) this.cursorPreview.leave();
    });
    this.on(this.canvas, 'pointerdown', (event) => this.pointerDown(event));
    this.on(this.canvas, 'pointermove', (event) => this.pointerMove(event));
    this.on(this.canvas, 'pointerup', (event) => this.pointerUp(event));
    this.on(this.canvas, 'pointercancel', (event) => {
      this.pointerUp(event);
      this.cursorPreview.leave();
    });
    // Native and non-passive so Ctrl+wheel can cancel the browser's page zoom.
    this.on(this.host, 'wheel', (event) => this.wheel(event), { passive: false });
    // Capture phase, so a key the tool consumes never reaches the shortcut handler (bubble).
    this.onWindow('keydown', (event) => this.toolKey(event), { capture: true });
    this.onWindow('keydown', (event) => {
      if (event.code !== 'Space' && event.key !== ' ') return;
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (!spaceTargetAllowed(event.target, this.canvas)) return;
      if (this.store.getState().dialog !== null) return;
      event.preventDefault();
      if (!this.spaceHeld) {
        this.spaceHeld = true;
        this.updateCursor();
      }
    });
    this.onWindow('keyup', (event) => {
      if (event.code !== 'Space' && event.key !== ' ') return;
      this.releaseSpace();
    });
    this.onWindow('keydown', (event) => {
      if (isMoveModifierKey(event.key)) this.setMoveModifier(true);
    });
    this.onWindow('keyup', (event) => {
      if (isMoveModifierKey(event.key)) this.setMoveModifier(false);
    });
    this.onWindow('blur', () => {
      this.cursorPreview.leave();
      this.releaseSpace();
      this.setMoveModifier(false);
    });
  }

  /** Whether a primary drag would go to the temporary Move right now. */
  private temporaryMoveArmed(): boolean {
    return this.moveModifierHeld && !NO_TEMPORARY_MOVE.has(this.store.getState().activeToolId);
  }

  /**
   * Tracks the temporary-Move modifier. Releasing it returns to the active tool, so a float the
   * temporary Move left behind is committed then (as a switch away from Move would).
   */
  private setMoveModifier(held: boolean): void {
    if (held !== this.moveModifierHeld) {
      this.moveModifierHeld = held;
      this.updateCursor();
    }
    if (!held && !this.gesture) this.commitTemporaryFloat();
  }

  private commitTemporaryFloat(): void {
    if (!this.temporaryFloat) return;
    this.temporaryFloat = false;
    if (isFloating()) void commitMove();
  }

  /**
   * Offers a keydown to the active tool's `onKey` while the canvas area (or the bare document)
   * has focus, no dialog is open and no text field is focused. When the tool returns true the
   * key is consumed: default prevented and propagation stopped, so no shortcut runs.
   */
  private toolKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (!toolKeyTargetAllowed(event.target, this.host)) return;
    if (this.store.getState().dialog !== null) return;
    // While the temporary Move's float is open its keys (Enter, Escape, shortcuts) go to Move.
    const floatOpen = this.temporaryFloat && isFloating();
    const tool = getTool(floatOpen ? 'move' : this.store.getState().activeToolId);
    if (!tool?.onKey) return;
    // Not during a temporary pan or move (Space, middle button, Ctrl/Cmd-drag).
    if (this.gesture && this.gesture.tool !== tool) return;
    const ctx = this.toolContext(tool);
    if (!ctx) return;
    if (tool.onKey(event, ctx) === true) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  private releaseSpace(): void {
    if (!this.spaceHeld) return;
    this.spaceHeld = false;
    this.updateCursor();
  }

  private pointerDown(event: PointerEvent): void {
    if (this.gesture) return;
    const temporaryHand = this.spaceHeld || event.button === 1;
    if (!temporaryHand && event.button !== 0) return;
    this.syncMoveModifier(event);
    const temporaryMove = !temporaryHand && this.temporaryMoveArmed();
    // A press without the modifier leaves the temporary Move: commit its float first.
    if (!temporaryMove) this.commitTemporaryFloat();
    const activeTool = getTool(this.store.getState().activeToolId);
    const tool = temporaryHand ? handTool : temporaryMove ? getTool('move') : activeTool;
    if (!tool) return;
    const ctx = this.toolContext(tool);
    if (!ctx) return;
    event.preventDefault();
    this.canvas.focus({ preventScroll: true });
    this.canvas.setPointerCapture(event.pointerId);
    this.gesture = { tool, pointerId: event.pointerId };
    this.cursorPreview.track(event);
    const pointers = toToolPointers(event, ctx.viewport, this.canvas.getBoundingClientRect());
    const pointer = pointers[pointers.length - 1];
    if (pointer) tool.onPointerDown?.(pointer, ctx);
    this.updateCursor();
  }

  /** Pointer events carry the modifier state: catch a press or release the keys missed. */
  private syncMoveModifier(event: PointerEvent): void {
    const held = moveModifier(event);
    if (held !== this.moveModifierHeld) this.setMoveModifier(held);
  }

  private pointerMove(event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture) this.syncMoveModifier(event);
    if (gesture && gesture.pointerId !== event.pointerId) return;
    this.cursorPreview.track(event);
    // Paint and Eyedropper need coalesced tool samples only during a gesture.
    const activeId = this.store.getState().activeToolId;
    if (!gesture && (PAINT_TOOL_IDS.includes(activeId) || activeId === 'eyedropper')) return;
    const tool = gesture?.tool ?? (this.spaceHeld ? null : getTool(activeId));
    if (!tool?.onPointerMove) return;
    const ctx = this.toolContext(tool);
    if (!ctx) return;
    const rect = this.canvas.getBoundingClientRect();
    for (const pointer of toToolPointers(event, ctx.viewport, rect)) {
      tool.onPointerMove(pointer, ctx);
    }
  }

  private pointerUp(event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    this.gesture = null;
    this.cursorPreview.track(event);
    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    const ctx = this.toolContext(gesture.tool);
    if (ctx) {
      const pointers = toToolPointers(event, ctx.viewport, this.canvas.getBoundingClientRect());
      const pointer = pointers[pointers.length - 1];
      if (pointer) gesture.tool.onPointerUp?.(pointer, ctx);
    }
    const activeId = this.store.getState().activeToolId;
    if (gesture.tool.id === 'move' && activeId !== 'move' && isFloating()) {
      // The temporary Move left a float: it stays open while the modifier is held.
      this.temporaryFloat = true;
      if (!moveModifier(event)) this.setMoveModifier(false);
    }
    this.updateCursor();
  }

  private wheel(event: WheelEvent): void {
    event.preventDefault();
    const { id, viewport } = this.active();
    if (id === null || !viewport) return;
    const pagePx = this.canvas.clientHeight;
    const dx = wheelPixels(event.deltaX, event.deltaMode, pagePx);
    const dy = wheelPixels(event.deltaY, event.deltaMode, pagePx);
    const zoomModifier = isMacPlatform() ? event.metaKey : event.ctrlKey;
    if (zoomModifier) {
      // Accumulate small (touchpad) deltas; one preset step per notch.
      if (Math.sign(dy) !== Math.sign(this.wheelAccumulator)) this.wheelAccumulator = 0;
      this.wheelAccumulator += dy;
      if (Math.abs(this.wheelAccumulator) < WHEEL_STEP_PX / 2) return;
      const steps = Math.max(1, Math.round(Math.abs(this.wheelAccumulator) / WHEEL_STEP_PX));
      const zoomOutward = this.wheelAccumulator > 0;
      this.wheelAccumulator = 0;
      const rect = this.canvas.getBoundingClientRect();
      const at = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      let next = viewport;
      for (let i = 0; i < steps; i++) next = zoomOutward ? zoomOut(next, at) : zoomIn(next, at);
      setViewport(id, next);
      return;
    }
    // Shift turns the wheel horizontal (some platforms already report it in deltaX).
    const horizontal = event.shiftKey ? dx || dy : dx;
    const vertical = event.shiftKey ? 0 : dy;
    if (horizontal === 0 && vertical === 0) return;
    setViewport(id, panBy(viewport, -horizontal, -vertical));
  }
}

const CANVAS_STYLE = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  display: 'block',
  outline: 'none',
  touchAction: 'none',
} as const;

/**
 * The canvas slot. The pasteboard is a colour-critical zone: flat neutral grey, no grain, no
 * pattern, no accents; outside the document the canvas is transparent so it shows through.
 */
export function CanvasView() {
  const hostRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hasDocument = useAppStore((state) => state.activeDocumentId !== null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const controller = new CanvasController(canvas, host, getAppStore());
    if (import.meta.env.DEV) {
      window.__pvCanvas = { canvas, flush: () => controller.flush() };
    }
    return () => {
      controller.dispose();
      if (import.meta.env.DEV && window.__pvCanvas?.canvas === canvas) delete window.__pvCanvas;
    };
  }, []);

  return (
    <section ref={hostRef} className="pasteboard" data-slot="canvas" aria-label="Canvas">
      {hasDocument ? null : <span className="caption">CANVAS</span>}
      <canvas ref={canvasRef} data-slot="canvas-surface" tabIndex={-1} style={CANVAS_STYLE} />
    </section>
  );
}
