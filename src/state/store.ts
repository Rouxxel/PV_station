// The single app store. Every top-level field is defined here, once; features keep their own
// state in `toolOptions` or inside the document. Feature logic lives in `state/actions/*`.

import { createStore, type StoreApi } from 'zustand/vanilla';
import { useStore } from 'zustand';
import type { BufferId, Document } from '../core/document/types';
import { HistoryBudget, type HistoryStack } from '../core/history/history';

export type Theme = 'carbon' | 'lab';

export interface DocumentEntry {
  doc: Document;
  history: HistoryStack;
  /** True after any change since the last save; cleared only by `markClean`. */
  dirty: boolean;
  filePath: string | null;
}

export interface Colors {
  /** Hex strings, `#rrggbb`. */
  fg: string;
  bg: string;
}

export interface UiState {
  theme: Theme;
  /** Panel id -> visible. */
  panels: Record<string, boolean>;
  rulers: boolean;
  guidesVisible: boolean;
  snap: boolean;
}

export interface DialogState {
  id: string;
  props: Record<string, unknown>;
}

/** CPU-side pixel and mask buffers (headless tests, save/load), keyed by `BufferId`. */
export type BufferStore = Map<BufferId, Uint8ClampedArray | Uint8Array>;

export interface AppState {
  documents: Record<string, DocumentEntry>;
  /** Tab order of open document ids. */
  documentOrder: string[];
  activeDocumentId: string | null;
  activeToolId: string;
  /** Tool id -> that tool's options. */
  toolOptions: Record<string, unknown>;
  colors: Colors;
  ui: UiState;
  dialog: DialogState | null;
  bufferStore: BufferStore;
}

/**
 * The store API plus the history budget shared by every open document's stack. The budget is
 * kept beside the state (not in it) because it is a mutable service, not renderable data.
 */
export type AppStore = StoreApi<AppState> & { readonly historyBudget: HistoryBudget };

/** Minimal key-value storage; `localStorage` in the app, an in-memory fake in tests. */
export interface UiStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const UI_STORAGE_KEY = 'pvstation.ui';

export const DEFAULT_PANELS: Readonly<Record<string, boolean>> = {
  properties: true,
  layers: true,
};

export const DEFAULT_TOOL_ID = 'move';

function defaultUi(): UiState {
  return {
    theme: 'carbon',
    panels: { ...DEFAULT_PANELS },
    rulers: false,
    guidesVisible: true,
    snap: true,
  };
}

/** The persisted subset of `UiState`. */
type PersistedUi = Pick<UiState, 'theme' | 'panels'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads the persisted theme and panel visibility; anything missing or invalid falls back. */
export function readPersistedUi(storage: UiStorage | null): PersistedUi {
  const fallback = defaultUi();
  const result: PersistedUi = { theme: fallback.theme, panels: fallback.panels };
  if (!storage) return result;
  let parsed: unknown;
  try {
    const raw = storage.getItem(UI_STORAGE_KEY);
    if (raw === null) return result;
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!isRecord(parsed)) return result;
  if (parsed['theme'] === 'carbon' || parsed['theme'] === 'lab') result.theme = parsed['theme'];
  const panels = parsed['panels'];
  if (isRecord(panels)) {
    for (const [id, visible] of Object.entries(panels)) {
      if (typeof visible === 'boolean') result.panels[id] = visible;
    }
  }
  return result;
}

function writePersistedUi(storage: UiStorage, ui: UiState): void {
  const persisted: PersistedUi = { theme: ui.theme, panels: ui.panels };
  try {
    storage.setItem(UI_STORAGE_KEY, JSON.stringify(persisted));
  } catch {
    // Storage full or blocked: the preference is simply not remembered for the next launch.
  }
}

/** `localStorage` when the runtime provides one, else null (Node without a storage file). */
export function browserStorage(): UiStorage | null {
  try {
    const storage = (globalThis as { localStorage?: UiStorage }).localStorage;
    return storage && typeof storage.getItem === 'function' ? storage : null;
  } catch {
    return null;
  }
}

export interface CreateAppStoreOptions {
  /** Where theme and panel visibility persist; `null` disables persistence. */
  storage?: UiStorage | null;
  historyBudget?: HistoryBudget;
}

export function createAppStore(options: CreateAppStoreOptions = {}): AppStore {
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const historyBudget = options.historyBudget ?? new HistoryBudget();
  const persisted = readPersistedUi(storage);

  const store = createStore<AppState>()(() => ({
    documents: {},
    documentOrder: [],
    activeDocumentId: null,
    activeToolId: DEFAULT_TOOL_ID,
    toolOptions: {},
    colors: { fg: '#000000', bg: '#ffffff' },
    ui: { ...defaultUi(), ...persisted },
    dialog: null,
    bufferStore: new Map(),
  }));

  if (storage) {
    store.subscribe((state, previous) => {
      if (state.ui.theme !== previous.ui.theme || state.ui.panels !== previous.ui.panels) {
        writePersistedUi(storage, state.ui);
      }
    });
  }

  return Object.assign(store, { historyBudget });
}

let appStore: AppStore | null = null;

/** The app-wide store, created on first use so importing this module has no side effects. */
export function getAppStore(): AppStore {
  appStore ??= createAppStore();
  return appStore;
}

/** React hook: subscribes a component to a slice of the app store. */
export function useAppStore<T>(selector: (state: AppState) => T): T {
  return useStore(getAppStore(), selector);
}
