import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { CanvasView } from './canvas/CanvasView.tsx';
import { DocumentTabs } from './canvas/DocumentTabs.tsx';
import { Guides } from './canvas/Guides.tsx';
import { Rulers } from './canvas/Rulers.tsx';
import { DialogHost } from './dialogs/DialogHost.tsx';
import { LayersPanel } from './dock/LayersPanel.tsx';
import { PropertiesPanel } from './dock/PropertiesPanel.tsx';
import { MenuBar } from './menu/MenuBar.tsx';
import { StatusBar } from './status/StatusBar.tsx';
import { OptionsBar } from './toolbar/OptionsBar.tsx';
import { Toolbar } from './toolbar/Toolbar.tsx';
import { useAppStore } from '../state/store';
import { VideoWorkspace } from './video/VideoWorkspace';
import { WorkspaceSwitch, useWorkspaceMode } from './video/WorkspaceSwitch';

const TOOLBAR_WIDTH = 40;
const DOCK_DEFAULT = 280;
const DOCK_MIN = 240;
const DOCK_MAX = 480;
const KEY_STEP = 8;
const KEY_STEP_LARGE = 40;

function clampDock(width: number): number {
  return Math.min(DOCK_MAX, Math.max(DOCK_MIN, Math.round(width)));
}

/** The shared application shell and the active editor layout. */
export function Workspace() {
  const mode = useWorkspaceMode();
  const isPhoto = mode === 'photo';
  const rulers = useAppStore((state) => state.ui.rulers);
  const [dockWidth, setDockWidth] = useState(DOCK_DEFAULT);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: dockWidth };
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    // The handle sits on the dock's left edge: moving left widens the dock.
    setDockWidth(clampDock(start.startWidth - (event.clientX - start.startX)));
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const next: Record<string, number> = {
      ArrowLeft: dockWidth + step,
      ArrowRight: dockWidth - step,
      Home: DOCK_MIN,
      End: DOCK_MAX,
    };
    const target = next[event.key];
    if (target === undefined) return;
    event.preventDefault();
    setDockWidth(clampDock(target));
  };

  return (
    <div
      className="workspace grain"
      data-slot="workspace"
      data-workspace={mode}
      style={{ gridTemplateColumns: `${TOOLBAR_WIDTH}px minmax(0, 1fr) ${dockWidth}px` }}
    >
      <div className="workspace__header">
        <MenuBar />
        <WorkspaceSwitch />
      </div>
      {isPhoto && <OptionsBar />}
      {isPhoto && <Toolbar />}
      <div className="canvas-area" data-slot="canvas-area" data-rulers={isPhoto && rulers}>
        <DocumentTabs />
        {isPhoto ? (
          <>
            <div className="ruler-corner" aria-hidden="true" />
            <Rulers orientation="top" />
            <Rulers orientation="left" />
            <CanvasView />
            {/* Guide interaction is canvas-wide and works with the rulers hidden. */}
            <Guides />
          </>
        ) : (
          <VideoWorkspace />
        )}
      </div>
      {isPhoto && (
        <div className="dock" data-slot="dock">
          <div
            className="dock__handle"
            data-slot="dock-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize dock"
            aria-valuemin={DOCK_MIN}
            aria-valuemax={DOCK_MAX}
            aria-valuenow={dockWidth}
            tabIndex={0}
            data-dragging={dragging ? '' : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={onKeyDown}
          />
          <PropertiesPanel />
          <LayersPanel />
        </div>
      )}
      <StatusBar />
      <DialogHost />
    </div>
  );
}
