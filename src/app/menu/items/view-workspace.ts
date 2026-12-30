import {
  getWorkspaceMode,
  setWorkspaceMode,
  workspaceLabels,
  type WorkspaceMode,
} from '../../video/WorkspaceSwitch';
import type { MenuEntry } from '../menuModel';

function workspaceItem(mode: WorkspaceMode, order: number): MenuEntry {
  return {
    id: `view.workspace.${mode}`,
    menu: 'View',
    submenu: 'Workspace',
    order,
    label: workspaceLabels[mode],
    checked: () => getWorkspaceMode() === mode,
    run: () => setWorkspaceMode(mode),
  };
}

export const items: readonly MenuEntry[] = [
  workspaceItem('photo', 950),
  workspaceItem('video', 960),
];
