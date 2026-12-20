// The tool contract. Every `src/tools/<tool>.ts` module exports `tool: Tool`; `registry.ts`
// collects them. Tools change documents only through `ctx.actions`, so every edit goes through
// history.

import type { Shortcut } from '../app/shortcuts';
import type { Dab, StrokeApplyParams } from '../core/brush/dabs';
import type { BufferId, Document, Rect } from '../core/document/types';
import type { Viewport } from '../core/geometry/viewport';
import type { Command } from '../core/history/history';
import type { AppStore, Colors } from '../state/store';

interface ToolOptionBase {
  /** Key in the tool's options record, e.g. `'size'`. Unique within one tool. */
  key: string;
  label: string;
}

export interface NumberToolOption extends ToolOptionBase {
  type: 'number';
  min: number;
  max: number;
  step: number;
  /** Display unit, e.g. `'px'` or `'%'`. */
  unit?: string;
  /** Decimals shown in the field. */
  decimals?: number;
  default: number;
}

export interface SelectToolOption extends ToolOptionBase {
  type: 'select';
  choices: readonly { value: string; label: string }[];
  default: string;
}

export interface ToggleToolOption extends ToolOptionBase {
  type: 'toggle';
  default: boolean;
}

export interface ColourToolOption extends ToolOptionBase {
  type: 'colour';
  /** Hex string, `#rrggbb`. */
  default: string;
}

/** One entry of a tool's options bar. */
export type ToolOption = NumberToolOption | SelectToolOption | ToggleToolOption | ColourToolOption;

export type ToolOptionValue = number | string | boolean;

/** A tool's current options: every schema key with its stored value or default. */
export type ToolOptionValues = Readonly<Record<string, ToolOptionValue>>;

/** A button on the options bar that runs a tool command. */
export interface ToolOptionsAction {
  /** Unique within the tool. */
  key: string;
  /** Accessible name and tooltip, e.g. `'Commit transform'`. */
  label: string;
  /** Glyph name for the options bar (`'commit'` = check mark, `'cancel'` = cross). */
  icon: 'commit' | 'cancel';
  run(): void;
}

/** One pointer sample in both document and canvas coordinates (see `input.ts`). */
export interface ToolPointer {
  /** Document pixels (fractional). */
  docX: number;
  docY: number;
  /** CSS pixels relative to the canvas element's top-left corner. */
  screenX: number;
  screenY: number;
  /** 0..1. Pen: the reported pressure; mouse and touch: always 1. */
  pressure: number;
  pointerType: string;
  /** `PointerEvent.buttons` bit mask (1 = primary, 2 = secondary, 4 = middle). */
  buttons: number;
  shiftKey: boolean;
  altKey: boolean;
  /** The shortcut modifier: Ctrl on Windows/Linux, Cmd (Meta) on macOS. */
  ctrlKey: boolean;
  timeStamp: number;
  pointerId: number;
}

/** Changed pixels of a finished stroke, in the buffer's own space (see `StrokeRenderer`). */
export interface StrokeReadback {
  rect: Rect;
  /** Straight RGBA8 for pixel layers, raw 8-bit values for masks; `rect`-sized. */
  pixels: Uint8ClampedArray | Uint8Array;
}

/**
 * A live stroke session on the view's renderer: dabs are previewed in the composite on the next
 * frame and the result is read back once at the end. Coordinates are the buffer's own pixels.
 */
export interface StrokeRenderer {
  /** Opens a session on a buffer of the active document; false when it cannot (no GPU). */
  beginStroke(bufferId: BufferId, params: StrokeParams): boolean;
  addStrokeDabs(dabs: readonly Dab[]): void;
  /** Closes the session; null when nothing was painted or the session was lost. */
  endStroke(): StrokeReadback | null;
  cancelStroke(): void;
}

/**
 * The brush parameters a stroke session needs (`BrushParams` from `core/brush/dabs`), including
 * the optional selection `clip` in the buffer's pixels.
 */
export type StrokeParams = StrokeApplyParams;

/**
 * Renderer handle given to tools. Members are optional: a view without a GPU renderer passes
 * an empty object, and tools must cope with a missing member.
 */
export type ToolRenderer = Partial<StrokeRenderer>;

/** Store actions available to tools. */
export interface ToolActions {
  readonly store: AppStore;
  /** Applies and records an undoable change to the active document. */
  commit(command: Command): boolean;
}

/** Context shared by every tool callback. */
export interface ToolBaseContext {
  actions: ToolActions;
  colors: Colors;
  /** This tool's current options (defaults merged with the stored values). */
  options: ToolOptionValues;
}

/** Context of `onActivate`/`onDeactivate`: tools switch even without an open document. */
export interface ToolActivationContext extends ToolBaseContext {
  doc: Document | null;
}

/** The document view a tool acts on: its live viewport and a way to change it (pan, zoom). */
export interface ToolView {
  /** The view's current viewport (reflects `setViewport` calls made during the gesture). */
  readonly viewport: Viewport;
  setViewport(viewport: Viewport): void;
}

/** Context of pointer and key handlers, which only run on a document view. */
export interface ToolContext extends ToolBaseContext {
  doc: Document;
  /** The viewport when the event arrived (the one its pointer coordinates were computed with). */
  viewport: Viewport;
  view: ToolView;
  renderer: ToolRenderer;
}

export interface Tool {
  /** Unique, e.g. `'brush'`. Stored in `activeToolId` and `toolOptions`. */
  id: string;
  label: string;
  /** A single letter in context `'canvas'`, e.g. `{ keys: 'B', context: 'canvas' }`. */
  shortcut?: Shortcut;
  /**
   * Tools sharing a toolbar slot. Within a group the letter selects the group's current tool and
   * Shift+letter cycles through the tools that share the letter.
   */
  group?: string;
  /** CSS `cursor` value shown over the canvas. */
  cursor: string;
  /** Icon name for the toolbar. */
  icon?: string;
  optionsSchema: readonly ToolOption[];
  /** Buttons shown after the options (e.g. Free Transform's Commit / Cancel). */
  optionsActions?: readonly ToolOptionsAction[];
  /**
   * A mode entered from a command rather than picked from the toolbar (e.g. Free Transform):
   * no toolbar button; it is made active and left by its command.
   */
  hidden?: boolean;
  onActivate?(ctx: ToolActivationContext): void;
  onDeactivate?(ctx: ToolActivationContext): void;
  onPointerDown?(p: ToolPointer, ctx: ToolContext): void;
  onPointerMove?(p: ToolPointer, ctx: ToolContext): void;
  onPointerUp?(p: ToolPointer, ctx: ToolContext): void;
  /** Returns true when the tool consumed the key. */
  onKey?(e: KeyboardEvent, ctx: ToolContext): boolean | void;
}

/** What every tool module exports. */
export interface ToolModule {
  tool: Tool;
}
