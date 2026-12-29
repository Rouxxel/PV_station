import { dabRadius } from '../../core/brush/dabs';
import { screenToDoc } from '../../core/geometry/viewport';
import type { AppStore } from '../../state/store';
import { paintBrushShape, paintBrushSize } from '../../tools/brush';
import { sampleToolColor } from '../../tools/eyedropper';
import { normalizePressure } from '../../tools/input';
import { getToolOptions } from '../../tools/registry';
import { getViewport } from './viewportState';
import './cursorPreview.css';

type PreviewTool = 'brush' | 'eraser' | 'eyedropper';

const SWATCH_SIZE = 26;
const SWATCH_OFFSET = 16;

/** Hover only records numbers; a separate DOM overlay updates at most once per frame. */
export class CursorPreview {
  private readonly element = document.createElement('div');
  private tool: PreviewTool | null = null;
  private frame = 0;
  private inside = false;
  private x = 0;
  private y = 0;
  private pressure = 1;
  private diameter = 0;

  constructor(
    host: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly store: AppStore,
  ) {
    this.element.className = 'cursor-preview';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.hidden = true;
    host.append(this.element);
  }

  setTool(toolId: string | undefined): void {
    const tool =
      toolId === 'brush' || toolId === 'eraser' || toolId === 'eyedropper' ? toolId : null;
    if (tool === this.tool) return;
    this.tool = tool;
    this.element.hidden = true;
    this.diameter = 0;
    this.element.style.backgroundColor = '';
    if (tool) this.element.dataset.cursorPreview = tool;
    else delete this.element.dataset.cursorPreview;
    if (tool === 'eyedropper') {
      this.element.style.width = this.element.style.height = `${SWATCH_SIZE}px`;
    }
    this.refresh();
  }

  track(event: PointerEvent): void {
    if (event.pointerType === 'touch' && event.buttons === 0) {
      this.leave();
      return;
    }
    this.inside = true;
    this.x = event.clientX;
    this.y = event.clientY;
    // A hovering pen reports zero; show the nominal size until it starts a stroke.
    this.pressure = event.buttons === 0 ? 1 : normalizePressure(event);
    this.refresh();
  }

  leave(): void {
    this.inside = false;
    this.element.hidden = true;
  }

  dispose(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.element.remove();
  }

  refresh(): void {
    if (this.tool && this.inside && !this.frame) this.frame = requestAnimationFrame(this.draw);
  }

  private readonly draw = (): void => {
    this.frame = 0;
    const tool = this.tool;
    if (!tool || !this.inside) return;
    const state = this.store.getState();
    const id = state.activeDocumentId;
    const viewport = id === null ? undefined : getViewport(id);
    const doc = id === null ? undefined : state.documents[id]?.doc;
    const rect = this.canvas.getBoundingClientRect();
    const x = this.x - rect.left;
    const y = this.y - rect.top;
    if (!doc || !viewport || x < 0 || y < 0 || x >= rect.width || y >= rect.height) {
      this.element.hidden = true;
      return;
    }

    const options = getToolOptions(tool, this.store);
    const style = this.element.style;
    if (tool === 'eyedropper') {
      const point = screenToDoc(viewport, { x, y });
      const color = sampleToolColor(doc, state.bufferStore, point.x, point.y, options);
      if (color === null) {
        this.element.hidden = true;
        return;
      }
      const swatchX =
        x + SWATCH_OFFSET + SWATCH_SIZE <= rect.width
          ? x + SWATCH_OFFSET
          : x - SWATCH_OFFSET - SWATCH_SIZE;
      const swatchY =
        y + SWATCH_OFFSET + SWATCH_SIZE <= rect.height
          ? y + SWATCH_OFFSET
          : y - SWATCH_OFFSET - SWATCH_SIZE;
      style.transform = `translate(${Math.max(0, swatchX)}px, ${Math.max(0, swatchY)}px)`;
      style.backgroundColor = color;
    } else {
      const size = paintBrushSize(options) * (options.pressureSize === true ? this.pressure : 1);
      const diameter = (2 * dabRadius(size) * viewport.zoom) / viewport.devicePixelRatio;
      if (diameter !== this.diameter) {
        this.diameter = diameter;
        style.width = style.height = `${diameter}px`;
      }
      const shape = paintBrushShape(options) === 'square' ? 'square' : 'circle';
      if (this.element.dataset.brushShape !== shape) this.element.dataset.brushShape = shape;
      style.transform = `translate(${x}px, ${y}px)`;
    }
    this.element.hidden = false;
  };
}
