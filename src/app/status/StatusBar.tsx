import type { ReactNode } from 'react';
import type { Document } from '../../core/document/types';
import { MIN_ACTIVE_UNDO_STEPS } from '../../core/history/history';
import { getAppStore, useAppStore } from '../../state/store';
import { useViewport } from '../canvas/viewportState';
import { Led } from '../ui/Led.tsx';
import './StatusBar.css';

/**
 * Zoom as a percentage with at most two decimals (presets like 1/12 are exact fractions):
 * `1 / 12` -> `8.33`, `1` -> `100`, `0.125` -> `12.5`.
 */
export function formatZoomPercent(zoom: number): string {
  return String(Math.round(zoom * 10000) / 100);
}

/** Denominator of the HISTORY counter: the undo steps guaranteed for the active document. */
const HISTORY_DISPLAY_MAX = MIN_ACTIVE_UNDO_STEPS;

const THIN_SPACE = '\u2009';

type GpuCapability = 'webgl2' | 'webgl2-8bit' | 'none';

let gpuCapability: GpuCapability | null = null;

/**
 * Probes WebGL2 and float render targets once with a throwaway canvas; later calls return the
 * cached result. Float targets missing means the renderer falls back to 8-bit intermediates.
 */
function probeGpu(): GpuCapability {
  if (gpuCapability) return gpuCapability;
  let result: GpuCapability = 'none';
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl) {
      result = gl.getExtension('EXT_color_buffer_float') ? 'webgl2' : 'webgl2-8bit';
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    result = 'none';
  }
  gpuCapability = result;
  return result;
}

const GPU_TEXT: Record<GpuCapability, string> = {
  webgl2: 'GPU: WEBGL2',
  'webgl2-8bit': 'GPU: WEBGL2 · 8-BIT FALLBACK',
  none: 'GPU: NONE',
};

const GPU_TONE: Record<GpuCapability, 'warn' | 'fault' | undefined> = {
  webgl2: undefined,
  'webgl2-8bit': 'warn',
  none: 'fault',
};

const COLOR_MODE_TEXT: Record<Document['colorSpace'], string> = {
  'srgb-8': '8-BIT SRGB',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

interface CellProps {
  cell: string;
  tone?: 'warn' | 'fault' | undefined;
  children: ReactNode;
}

function Cell({ cell, tone, children }: CellProps) {
  return (
    <span className="statusbar__cell" data-cell={cell} data-tone={tone}>
      {children}
    </span>
  );
}

function Unit({ children }: { children: string }) {
  return (
    <span className="statusbar__unit">
      {THIN_SPACE}
      {children}
    </span>
  );
}

/**
 * Bottom status bar (AESTHETICS.md §4.5): zoom, size, resolution, colour mode, GPU capability,
 * undo steps left and the save state of the active document.
 */
export function StatusBar() {
  const activeId = useAppStore((state) => state.activeDocumentId);
  // The entry object is replaced on every commit, undo, redo and dirty change, so selecting its
  // identity re-renders the bar whenever the history count or save state can have changed.
  const entry = useAppStore((state) =>
    state.activeDocumentId === null ? null : (state.documents[state.activeDocumentId] ?? null),
  );
  const viewport = useViewport(activeId);
  const gpu = probeGpu();

  const gpuCell = (
    <Cell cell="gpu" tone={GPU_TONE[gpu]}>
      {GPU_TEXT[gpu]}
    </Cell>
  );

  if (activeId === null || entry === null) {
    return (
      <section className="slot grain statusbar" data-slot="status" aria-label="Status bar">
        <Cell cell="zoom">—</Cell>
        <Cell cell="document">NO DOCUMENT</Cell>
        <span className="statusbar__spacer" />
        {gpuCell}
      </section>
    );
  }

  const { doc, dirty } = entry;
  const history = Math.min(getAppStore().historyBudget.remaining(activeId), HISTORY_DISPLAY_MAX);

  return (
    <section className="slot grain statusbar" data-slot="status" aria-label="Status bar">
      <Cell cell="zoom">
        <span className="num">{formatZoomPercent(viewport?.zoom ?? 1)}</span>
        <Unit>%</Unit>
      </Cell>
      <Cell cell="size">
        <span className="num">
          {doc.width} × {doc.height}
        </span>
        <Unit>PX</Unit>
      </Cell>
      <Cell cell="ppi">
        <span className="num">{doc.ppi}</span>
        <Unit>PPI</Unit>
      </Cell>
      <Cell cell="color-mode">{COLOR_MODE_TEXT[doc.colorSpace]}</Cell>
      <span className="statusbar__spacer" />
      {gpuCell}
      <Cell cell="history">
        HISTORY{' '}
        <span className="num">
          {pad2(history)}/{HISTORY_DISPLAY_MAX}
        </span>
      </Cell>
      <Cell cell="save">
        <Led on color={dirty ? 'warn' : 'ok'} />
        {dirty ? 'UNSAVED' : 'SAVED'}
      </Cell>
    </section>
  );
}
