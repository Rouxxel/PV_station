import { useLayoutEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

export type WorkspaceMode = 'photo' | 'video';

export const workspaceLabels = { photo: 'Photo', video: 'Video' } as const;

// The editor view is independent of the active tab, document, and history.
const workspaceMode = createStore<WorkspaceMode>()(() => 'photo');

export const getWorkspaceMode = workspaceMode.getState;

export function setWorkspaceMode(mode: WorkspaceMode): void {
  workspaceMode.setState(mode, true);
}

export function useWorkspaceMode(): WorkspaceMode {
  return useStore(workspaceMode);
}

export function WorkspaceSwitch() {
  const mode = useWorkspaceMode();
  const previousMode = useRef(mode);
  const selected = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    // A View command can dismiss the editor that previously held focus.
    if (previousMode.current !== mode && document.activeElement === document.body) {
      selected.current?.focus();
    }
    previousMode.current = mode;
  }, [mode]);

  return (
    <div className="workspace-switch" role="group" aria-label="Workspace">
      {(['photo', 'video'] as const).map((option) => (
        <button
          key={option}
          ref={mode === option ? selected : undefined}
          type="button"
          aria-pressed={mode === option}
          onClick={() => setWorkspaceMode(option)}
        >
          {workspaceLabels[option]}
        </button>
      ))}
    </div>
  );
}
