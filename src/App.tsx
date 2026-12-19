import { useEffect } from 'react';
import { Workspace } from './app/Workspace.tsx';
import { checkRecovery, startAutosave } from './io/autosave';

/** The startup recovery check runs once per app start, even when effects run twice. */
let recoveryCheck: Promise<unknown> | null = null;

export function App() {
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    recoveryCheck ??= checkRecovery();
    void recoveryCheck.then(() => {
      if (!cancelled) stop = startAutosave();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  return (
    <div id="app-root" data-testid="app-root">
      <Workspace />
    </div>
  );
}
