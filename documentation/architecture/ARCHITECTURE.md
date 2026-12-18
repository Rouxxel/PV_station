# System Architecture

PV Station Phase 1 is a single Tauri 2 desktop app. Almost all logic lives in the TypeScript frontend; the Rust side is a thin shell for native file dialogs and atomic file I/O. Design rules:

- **`src/core/` is pure TypeScript:** no React, DOM, WebGL or Tauri imports. Document model, history, selection math, adjustment/blend reference maths and the project format live here and are unit-tested in Node (Vitest).
- **`src/render/` owns WebGL2.** It turns a `Document` into pixels. Every shader has a CPU reference in `src/core/` that defines what correct means; GPU-vs-CPU tests run in real Chromium (Playwright).
- **`src/tools/`:** one file per tool, all implementing one `Tool` interface, registered in one registry.
- **`src/app/` is React UI only.** It reads and writes state through the store and never touches WebGL directly; it gets a `Renderer` handle.
- **Pixel data:** canonical copies are GPU textures; CPU copies (`Uint8ClampedArray` RGBA / `Uint8Array` alpha) are made only for history snapshots, save/export, eyedropper and tests.
- **Integrated graphics are the target.** Keep texture count and size in check (max 4K×4K per layer texture in Phase 1, document max 16384 px with tiling deferred: documents above 8192 px on a side show a "large document, may be slow" warning).

## 1. Directory & File Map
```text
/
├── package.json                 # scripts: dev, build, typecheck, lint, format, test, e2e, bench, tauri
├── package-lock.json
├── index.html
├── vite.config.ts
├── vitest.config.ts
├── playwright.config.ts
├── tsconfig.json
├── eslint.config.js
├── .prettierrc.json
├── .github/workflows/ci.yml
├── src/
│   ├── main.tsx                 # React entry
│   ├── App.tsx                  # mounts <Workspace/>, global keyboard shortcuts
│   ├── core/                    # PURE TS — no React/DOM/WebGL/Tauri
│   │   ├── document/
│   │   │   ├── types.ts         # Document, Layer, PixelLayer, AdjustmentLayer, LayerMask, BlendMode, ids
│   │   │   ├── ops.ts           # pure document operations (add/remove/reorder/update layer, ...)
│   │   │   └── ops.test.ts
│   │   ├── history/
│   │   │   ├── history.ts       # command-based undo/redo stack with memory budget
│   │   │   └── history.test.ts
│   │   ├── selection/
│   │   │   ├── selection.ts     # Selection (alpha bitmap + bounds), combine modes, feather, invert
│   │   │   ├── rasterize.ts     # rect/ellipse/polygon -> alpha bitmap
│   │   │   └── *.test.ts
│   │   ├── adjustments/
│   │   │   ├── types.ts         # HslParams, CurvesParams, LevelsParams, ExposureParams, defaults
│   │   │   ├── reference.ts     # CPU reference implementations (per-pixel)
│   │   │   ├── curves.ts        # curve -> 256-entry LUT (monotone cubic)
│   │   │   └── *.test.ts
│   │   ├── blend/
│   │   │   ├── blendModes.ts    # CPU reference formulas for the 12 blend modes
│   │   │   └── blendModes.test.ts
│   │   ├── geometry/
│   │   │   ├── viewport.ts      # pan/zoom, screen<->document matrices
│   │   │   ├── transform.ts     # affine 2D transforms for Free Transform/Crop
│   │   │   └── *.test.ts
│   │   └── project/
│   │       ├── format.ts        # .pvs manifest schema, version, (de)serialize via injected PNG codec
│   │       ├── validate.ts      # manifest validation at the load boundary
│   │       └── *.test.ts
│   ├── render/                  # WebGL2 only
│   │   ├── gl/
│   │   │   ├── context.ts       # context creation, capability checks, lost-context handling
│   │   │   ├── textures.ts      # texture/FBO pool, upload/readback
│   │   │   └── program.ts       # shader compile/link helpers
│   │   ├── shaders/             # *.glsl.ts (GLSL ES 3.00 as exported strings)
│   │   │   ├── composite.glsl.ts   # layer + mask + opacity + 12 blend modes
│   │   │   ├── adjustments.glsl.ts # HSL, curves (LUT texture), levels, exposure
│   │   │   ├── brush.glsl.ts       # brush dab stamping
│   │   │   └── overlay.glsl.ts     # quick-mask overlay, marching ants, transform box
│   │   ├── renderer.ts          # Renderer: owns GL, renders Document + Viewport to canvas
│   │   ├── compositor.ts        # walks the layer stack, applies blend/adjustment passes
│   │   ├── brushEngine.ts       # stroke interpolation -> dabs -> layer/mask texture
│   │   └── pixels.ts            # CPU<->GPU pixel transfer helpers (snapshots, export, eyedropper)
│   ├── tools/
│   │   ├── types.ts             # Tool interface, ToolContext, pointer event types
│   │   ├── registry.ts          # tool id -> Tool, shortcut letters
│   │   ├── move.ts  transform.ts  marquee.ts  lasso.ts  brush.ts  eraser.ts
│   │   ├── eyedropper.ts  crop.ts  hand.ts  zoom.ts  quickMask.ts
│   ├── state/
│   │   ├── store.ts             # zustand store: open docs, active doc, active tool, colours, UI flags
│   │   └── actions.ts           # store actions that wrap core ops + history push
│   ├── io/
│   │   ├── native.ts            # ONLY place that calls Tauri invoke/dialog; browser fallback for tests
│   │   ├── imageCodec.ts        # PNG/JPEG/WebP decode/encode via createImageBitmap/OffscreenCanvas
│   │   └── fileActions.ts       # open/place/save/export flows
│   ├── app/                     # React UI
│   │   ├── Workspace.tsx        # layout grid
│   │   ├── menu/MenuBar.tsx  menu/menuModel.ts
│   │   ├── toolbar/Toolbar.tsx  toolbar/OptionsBar.tsx  toolbar/ColorSwatches.tsx
│   │   ├── canvas/CanvasView.tsx  canvas/DocumentTabs.tsx  canvas/Rulers.tsx
│   │   ├── dock/LayersPanel.tsx  dock/PropertiesPanel.tsx  dock/adjustments/*.tsx
│   │   ├── dialogs/NewDocumentDialog.tsx  dialogs/ExportDialog.tsx  dialogs/ConfirmDialog.tsx
│   │   ├── status/StatusBar.tsx
│   │   └── theme.css            # design tokens (AESTHETICS.md §11), data-theme="carbon"|"lab"
│   └── test/fixtures/           # small deterministic images + manifests
├── e2e/                         # Playwright (Chromium) against the Vite dev server
│   ├── gpu-reference.spec.ts    # GPU output vs CPU reference
│   ├── workflows.spec.ts        # UI flows
│   └── bench/bench.spec.ts      # performance benchmark (local only, real GPU)
└── src-tauri/
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json          # app id com.rouxxel.pvstation, CSP without remote origins
    ├── capabilities/default.json
    ├── icons/
    └── src/
        ├── main.rs
        ├── lib.rs               # builder, plugin + command registration
        └── commands/files.rs    # read_file, write_file_atomic
```

## 2. Module Boundaries & Responsibilities
Allowed dependency direction: `app -> state -> core`, `app -> render -> core`, `app -> tools -> (state, core, render)`, `io -> core`, `app/state -> io`. `core` imports nothing from the others. Only `io/native.ts` imports `@tauri-apps/*`.

- **Document model (`src/core/document`):** immutable-update data types and pure operations. Layers reference pixel/mask buffers by `BufferId`; the buffers themselves live in the renderer's texture pool (GPU) or in a `BufferStore` map (CPU, for tests and save/load).
- **History (`src/core/history`):** `HistoryStack` of `Command { label; apply(doc): Document; revert(doc): Document; bytes: number }`. Pixel-changing commands carry before/after snapshots of only the dirty rectangle. Budget: at least 50 steps, oldest dropped beyond 50 steps or 1.5 GB.
- **Selection (`src/core/selection`):** `Selection = { width; height; alpha: Uint8Array; bounds: Rect } | null`. Rasterizes marquee/lasso shapes, combines (new/add/subtract/intersect), feathers (box-blur approximation of Gaussian), inverts. Quick Mask edits the same alpha.
- **Adjustments & blend references (`src/core/adjustments`, `src/core/blend`):** typed params, defaults, and per-pixel CPU reference functions. These define correctness for the shaders.
- **Geometry (`src/core/geometry`):** viewport (zoom 0.01–32, pan, cursor-anchored zoom) and affine transforms.
- **Project format (`src/core/project`):** `.pvs` (de)serialization; see §3. Takes a `PngCodec` interface so it runs in Node tests.
- **Renderer (`src/render`):** `Renderer` API: `attach(canvas)`, `setDocument(doc, buffers)`, `render(viewport, overlays)`, `uploadBuffer(id, pixels)`, `readBuffer(id, rect?)`, `readComposite(rect?)`, `stroke(target: BufferId, dabs, params)`, `dispose()`. Re-renders only when something changed; adjustment slider drags re-run the compositor from the adjusted layer upward, using cached composites of the layers below.
- **Tools (`src/tools`):** each tool is `Tool { id; shortcut; cursor; onPointerDown/Move/Up(e, ctx); onKey?(e, ctx); optionsSchema }`. Tools change documents only through `ctx.actions` (store actions) so every change goes through history.
- **State (`src/state`):** a single zustand store; `actions.ts` is the only place that combines core ops with history pushes and dirty flags.
- **IO (`src/io`):** native dialogs and bytes via Tauri; image codecs in the webview; `fileActions` orchestrates open/place/save/export and error dialogs.
- **UI (`src/app`):** layout, panels, dialogs, menus, shortcuts. Menu items are data (`menuModel.ts`: id, label, shortcut, enabled(state), run(actions)).
- **Rust shell (`src-tauri`):** `tauri-plugin-dialog` for open/save pickers; custom commands `read_file(path) -> Vec<u8>` and `write_file_atomic(path, bytes)` (write to `<path>.tmp`, fsync, rename). No network plugins; the CSP allows no remote origins.

## 3. Data Models & API Contracts
```ts
// src/core/document/types.ts
export type LayerId = string;          // nanoid-style, unique per document
export type BufferId = string;
export type BlendMode =
  | 'normal' | 'multiply' | 'screen' | 'overlay' | 'soft-light' | 'hard-light'
  | 'darken' | 'lighten' | 'color-dodge' | 'color-burn' | 'difference' | 'exclusion';

export interface LayerMask { buffer: BufferId; enabled: boolean; }   // 8-bit alpha, document-sized

interface LayerBase {
  id: LayerId; name: string; visible: boolean; locked: boolean;
  opacity: number;                     // 0..1
  blendMode: BlendMode;
  mask: LayerMask | null;
}
export interface PixelLayer extends LayerBase {
  kind: 'pixel';
  buffer: BufferId;                    // RGBA8, straight (non-premultiplied) alpha in storage
  width: number; height: number;       // buffer size
  offsetX: number; offsetY: number;    // placement in document space
}
export type AdjustmentParams =
  | { type: 'hsl'; params: HslParams }
  | { type: 'curves'; params: CurvesParams }
  | { type: 'levels'; params: LevelsParams }
  | { type: 'exposure'; params: ExposureParams };
export interface AdjustmentLayer extends LayerBase { kind: 'adjustment'; adjustment: AdjustmentParams; }
export type Layer = PixelLayer | AdjustmentLayer;

export interface Document {
  id: string; name: string;
  width: number; height: number;       // 1..16384
  layers: Layer[];                     // index 0 = bottom
  activeLayerId: LayerId | null;
  selection: Selection | null;
  colorSpace: 'srgb-8';
}
```

```ts
// src/core/adjustments/types.ts
export interface HslRange { hue: number; saturation: number; lightness: number } // -180..180, -100..100, -100..100
export interface HslParams { master: HslRange; ranges: Record<'reds'|'yellows'|'greens'|'cyans'|'blues'|'magentas', HslRange> }
export interface CurvePoint { x: number; y: number }                // 0..255, 2..16 points, x strictly increasing
export interface CurvesParams { rgb: CurvePoint[]; r: CurvePoint[]; g: CurvePoint[]; b: CurvePoint[] }
export interface LevelsChannel { inBlack: number; inWhite: number; gamma: number; outBlack: number; outWhite: number } // gamma 0.1..9.99
export interface LevelsParams { rgb: LevelsChannel; r: LevelsChannel; g: LevelsChannel; b: LevelsChannel }
export interface ExposureParams { exposure: number; offset: number; gamma: number } // -20..20 EV, -0.5..0.5, 0.01..9.99
```

**Compositing maths (shared by the CPU reference and the shaders):** 8-bit values are processed as floats in sRGB space without gamma linearisation (matching Photoshop's 8-bit default). For each visible layer from the bottom: `as = layerAlpha * opacity * maskValue`; separable blend `B(cb, cs)` per W3C Compositing and Blending Level 1; colour `cs' = (1 - ab) * cs + ab * B(cb, cs)`, then source-over with `as`. Adjustment layers compute `adjusted = f(below)` and combine as `blend(below, adjusted)` mixed by `opacity * maskValue`.

**Project file `.pvs`:** a ZIP archive written and read with `fflate` in the frontend:
```text
manifest.json          # { format: "pvs", version: 1, app: "PV Station <semver>",
                       #   document: { ...Document without pixel data... },
                       #   buffers: { [BufferId]: { path, kind: "rgba8" | "alpha8", width, height } } }
buffers/<BufferId>.png # RGBA PNG for pixel layers, greyscale PNG for masks
thumbnail.png          # max 256 px on the longest side
```
Loading validates the manifest (`validate.ts`) before touching state: a `version` above 1 is an error, and a missing buffer file is an error that names the file.

**Rust commands (`src-tauri/src/commands/files.rs`):**
```rust
#[tauri::command] async fn read_file(path: String) -> Result<Vec<u8>, String>;
#[tauri::command] async fn write_file_atomic(path: String, bytes: Vec<u8>) -> Result<(), String>;
```
Errors are fixed labels (`not-found`, `permission-denied`, `io-error`), never raw OS strings. Bytes cross the IPC boundary as raw binary, not JSON number arrays: `read_file` returns `tauri::ipc::Response`, and `write_file_atomic` receives the bytes as a raw `tauri::ipc::Request` body with the path in a header. The signatures above show intent; the scaffold issue fixes the exact Tauri 2 types.

**Tool contract (`src/tools/types.ts`):** `ToolContext = { doc; viewport; renderer; actions; colors; options }`; pointer events carry document-space coordinates, buttons, modifiers and pressure (default 1).

## 4. Shared / High-Contention Files
Edit these serially, or touch only the symbols your issue owns:
- `package.json`, `package-lock.json`: dependency and script changes (one issue at a time).
- `src/core/document/types.ts`: the central model; extend only in dedicated issues.
- `src/state/store.ts`, `src/state/actions.ts`: each issue owns its own action functions.
- `src/tools/registry.ts`: one line per tool.
- `src/app/menu/menuModel.ts`: each issue owns its menu items.
- `src/app/Workspace.tsx`: layout; panels live in separate files.
- `src/render/compositor.ts`, `src/render/shaders/composite.glsl.ts`, `src/render/shaders/adjustments.glsl.ts`: blend and adjustment passes are added in separate, scheduled issues.
- `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, `src-tauri/src/lib.rs`: plugin and command registration.
- `.github/workflows/ci.yml`.
