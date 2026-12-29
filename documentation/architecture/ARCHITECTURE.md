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
├── index.html                   # app entry
├── gallery.html                 # dev-only UI primitives gallery (not in production build)
├── harness.html                 # dev-only GPU/e2e test harness (not in production build)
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
│   │   │   ├── tree.ts          # layer-tree helpers: paths, find, move in/out of groups, clipping bases
│   │   │   ├── imageOps.ts      # image size, canvas size, rotate, flip, trim, reveal all (orchestration)
│   │   │   └── ops.test.ts
│   │   ├── history/
│   │   │   ├── history.ts       # command-based undo/redo stack with memory budget
│   │   │   ├── compress.ts      # deflate level 1 snapshot (de)compression, dirty-rect extract/apply (new arrays)
│   │   │   └── history.test.ts
│   │   ├── selection/
│   │   │   ├── selection.ts     # Selection (alpha bitmap + bounds), combine modes, feather, invert
│   │   │   ├── rasterize.ts     # rect/ellipse/polygon -> anti-aliased alpha bitmap (4x4 supersampling)
│   │   │   ├── floodFill.ts     # tolerance flood fill (shared by Magic Wand and Paint Bucket)
│   │   │   ├── morphology.ts    # expand, contract, smooth, border (Select > Modify, Edit > Stroke)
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
│   │   │   ├── resample.ts      # CPU reference resamplers: nearest, bilinear, bicubic (Catmull-Rom)
│   │   │   ├── snapping.ts      # snap targets (guides, canvas, layer bounds, selection) + threshold
│   │   │   └── *.test.ts
│   │   ├── compositing/
│   │   │   ├── reference.ts     # CPU reference compositor for the full layer tree (§3 maths)
│   │   │   └── reference.test.ts
│   │   ├── brush/dabs.ts        # stroke -> dab positions/sizes (spacing, pressure); CPU dab coverage reference
│   │   ├── color/convert.ts     # hex / RGB / HSB conversions and parsing
│   │   ├── fill/gradient.ts     # CPU reference for linear/radial gradients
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
│   │   │   ├── fill.glsl.ts        # solid fill + linear/radial gradient through selection
│   │   │   └── resample.glsl.ts    # nearest/bilinear/bicubic for transform, image size, rotate
│   │   ├── passes/              # overlay passes, auto-registered (*.pass.ts: { id, order, draw })
│   │   │   ├── selection.pass.ts  quickMask.pass.ts  transform.pass.ts  crop.pass.ts  guides.pass.ts  ...
│   │   ├── renderer.ts          # Renderer: owns GL, renders Document + Viewport + overlay passes
│   │   ├── compositor.ts        # walks the layer tree; compositeLayers(layers, target) also used by merge/flatten
│   │   ├── brushEngine.ts       # dabs -> layer/mask texture, optional selection clip
│   │   └── pixels.ts            # CPU<->GPU pixel transfer helpers (snapshots, export, eyedropper)
│   ├── tools/                   # every *.ts here except types/registry/input/tests is a tool module
│   │   ├── types.ts             # Tool interface (id, shortcut, cursor, optionsSchema, handlers), ToolContext
│   │   ├── registry.ts          # auto-registers tool modules via import.meta.glob; never edited per tool
│   │   ├── input.ts             # PointerEvent -> ToolPointer (coalesced events, pen pressure, DPR)
│   │   ├── move.ts  transform.ts  marquee.ts  lasso.ts  magicWand.ts  brush.ts  eraser.ts
│   │   ├── paintBucket.ts  gradient.ts  eyedropper.ts  crop.ts  hand.ts  zoom.ts  quickMask.ts
│   ├── state/
│   │   ├── store.ts             # zustand store: open docs, active doc, active tool, tool options, colours, UI flags, dialogs
│   │   ├── historyWorker.ts     # Web Worker: compresses/decompresses history snapshots
│   │   └── actions/             # one module per feature area; each wraps core ops + history push
│   │       ├── documents.ts  history.ts  ui.ts  colors.ts  layers.ts  layerMerge.ts  paint.ts  masks.ts
│   │       ├── selection.ts  move.ts  fill.ts  transform.ts  guides.ts  adjustments.ts  groups.ts  clipping.ts
│   ├── io/
│   │   ├── native.ts            # ONLY place that calls Tauri invoke/dialog; browser fallback for tests
│   │   ├── imageCodec.ts        # PNG/JPEG/WebP decode (createImageBitmap + WebGL2 readback, byte-exact); own lossless PNG encoder; JPEG via canvas
│   │   ├── pngCodecAdapter.ts   # PngCodec for .pvs: RGBA layers + 8-bit grey masks, Node-safe decode of simple PNGs
│   │   ├── ppiMetadata.ts       # writes PPI into PNG pHYs / JPEG JFIF density
│   │   ├── fileActions.ts       # open/place/save/export flows
│   │   ├── autosave.ts          # 2-min recovery copies in app data dir, recovery index, restore flow
│   │   ├── projectSerialization.ts # Copies recovery buffers in bounded chunks and calls the worker
│   │   └── projectSerialization.worker.ts # Encodes recovery PNGs and the project archive
│   ├── app/                     # React UI
│   │   ├── Workspace.tsx        # layout grid with fixed slots; each slot is its own component file
│   │   ├── ui/                  # tactile primitives per AESTHETICS.md §5: Button, Switch, Led, Lcd,
│   │   │                        #   NumericField (also the shared value-control helpers), Fader, Knob;
│   │   │                        #   ui.css (their styles); Gallery.tsx (dev-only page, gallery.html)
│   │   ├── menu/MenuBar.tsx  menu/menuModel.ts   # menuModel aggregates menu/items/*.ts via import.meta.glob
│   │   ├── menu/items/*.ts      # one module per feature: menu items (menu, order, label, shortcut, enabled, run)
│   │   ├── toolbar/Toolbar.tsx  toolbar/OptionsBar.tsx  toolbar/ColorSwatches.tsx  toolbar/toolbar.css
│   │   ├── toolbar/toolSource.ts  toolbar/tooltip.tsx   # injectable tool registry (harness tests); tooltips portal into <body>
│   │   ├── canvas/CanvasView.tsx  canvas/DocumentTabs.tsx  canvas/Rulers.tsx  canvas/Guides.tsx
│   │   ├── canvas/viewportState.ts  # per-document viewports (own small store: main store fields are fixed)
│   │   ├── shortcuts.ts         # THE shortcut table: aggregates shortcuts declared by tools and menu items + conflict test
│   │   ├── dock/LayersPanel.tsx  dock/LayerRow.tsx  dock/PropertiesPanel.tsx  dock/adjustments/*.tsx
│   │   ├── dialogs/DialogHost.tsx  # renders the open dialog; dialogs register via import.meta.glob (`dialog = { id, component, width? }`)
│   │   ├── dialogs/*Dialog.tsx  # NewDocument, Confirm, Export, ImageSize, CanvasSize, Fill, Stroke,
│   │   │                        #   SelectModify, ColorPicker, Recovery
│   │   ├── status/StatusBar.tsx  status/StatusBar.css
│   │   └── theme.css            # design tokens (AESTHETICS.md §11), data-theme="carbon"|"lab"
│   └── test/
│       ├── fixtures/            # small deterministic images + manifests
│       └── harness/             # browser test harness modules for e2e (auto-registered on harness.html)
├── e2e/                         # Playwright (Chromium) against the Vite dev server
│   ├── gpu/*.spec.ts            # GPU output vs CPU reference, one spec per feature (composite, adjustments, groups, ...)
│   ├── ui/*.spec.ts             # component and panel behaviour (gallery.html / index.html)
│   ├── workflows.spec.ts        # end-to-end user flows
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
        └── commands/files.rs    # read_file, write_file_atomic, remove_file, list_dir
```

## 2. Module Boundaries & Responsibilities
Allowed dependency direction: `app -> state -> core`, `app -> render -> core`, `app -> tools -> (state, core, render)`, `io -> core`, `app/state -> io`. `core` imports nothing from the others. Only `io/native.ts` imports `@tauri-apps/*`.

- **Document model (`src/core/document`):** immutable-update data types and pure operations. The document holds a layer **tree** (groups contain children); `tree.ts` addresses layers by id and path. Layers reference pixel/mask buffers by `BufferId`; the buffers themselves live in the renderer's texture pool (GPU) or in a `BufferStore` map (CPU, for tests and save/load).
- **History (`src/core/history`):** Pixel commands retain compressed before/after snapshots of dirty rectangles. The editor installs the new pixels immediately and queues the history push. The history worker deflates the copied rectangles and prepares large undo/redo restores. Snapshot extraction copies dirty rectangles in 256 KiB row bands. The worker joins the bands before deflating them, so the editor does not allocate two full-image snapshots at commit. The worker-failure compression fallback yields between 128 KiB chunks. Restore fallback streams deflate data through Chromium and yields while copying the patch. Undo/redo requests run in stack order, and a prepared pixel restore is applied only while the document, source buffer and step still match. The shared 1.5 GB budget uses retained compressed bytes and preserves the active document's 50 newest steps when the budget allows.
- **Selection (`src/core/selection`):** `Selection = { width; height; alpha: Uint8Array; bounds: Rect } | null`. Rasterizes marquee/lasso shapes, combines (new/add/subtract/intersect), feathers (3-pass box-blur approximation of Gaussian), inverts, flood-fills by tolerance (`floodFill.ts`) and modifies by morphology (`morphology.ts`: expand/contract = distance threshold, smooth = blur + threshold, border = expand XOR contract). Quick Mask edits the same alpha. Anti-aliased shapes use 4×4 supersampled coverage per pixel. Selection history steps are commands with `marksDirty: false` (a `Command` may opt out of marking the document unsaved), because the selection is not saved in `.pvs`. Quick Mask keeps an editable r8 buffer per document (`state/actions/selection.ts`); while it is on, painting, selection commands, Fill and Gradient edit that buffer and the renderer hides the ants. Large marquee, lasso, Magic Wand and Select > Modify kernels run on a dedicated worker. The editor checks document and selection identity before recording the result as a history step. The marching-ants pass computes and caches large outline geometry in a worker before uploading it to WebGL.
- **Adjustments & blend references (`src/core/adjustments`, `src/core/blend`):** typed params, defaults, and per-pixel CPU reference functions. These define correctness for the shaders.
- **Geometry (`src/core/geometry`):** viewport (zoom 0.01–32, pan, cursor-anchored zoom), affine transforms, CPU reference resamplers (nearest, bilinear, bicubic Catmull-Rom; these define correctness for `resample.glsl.ts`), and snapping (returns the snapped position and the active snap lines for the overlay; threshold 6 screen px converted through the viewport). The five drag tools (Move, Transform, Marquee, Crop, Gradient) snap their dragged geometry through `src/tools/shared/snapping.ts`; matched targets flash as transient snap lines in the guides pass while the drag lasts.
- **Compositing reference (`src/core/compositing`):** CPU implementation of the full §3 compositing maths over the layer tree. Slow but exact; it is the oracle for every GPU test.
- **Project format (`src/core/project`):** `.pvs` (de)serialization; see §3. Takes a `PngCodec` interface so it runs in Node tests.
- **Renderer (`src/render`):** `Renderer` API: `attach(canvas)`, `setDocument(doc, buffers)` (re-uploads a buffer only when its array object changes, so buffers are replaced, never mutated), `setViewport(viewport)`, `render()` (draws only when the document, viewport or an overlay pass changed; returns whether it drew), `uploadBuffer(id, pixels)`, `readBuffer(id, rect?)`, `readComposite(rect?)`, `compositeLayers(layers, buffers?)`, a stroke session for painting (`beginStroke(bufferId, params)`, `addStrokeDabs(dabs)`, `endStroke()` → `{ rect, pixels }` straight RGBA8 or mask bytes, `cancelStroke()`, `stroking`; the in-progress result replaces that buffer in the composite every frame), `setMaskView(bufferId | null)` (shows one mask as greyscale instead of the composite), `setAdjustmentPreview(preview | null)` (a render-only parameter override of one adjustment layer), `stats`, `dispose()`. Overlay passes are collected from `render/passes/*.pass.ts` and drawn in `order` after the composite. Free Transform sessions render the transformed preview from the untouched source texture every frame and resample once on commit. Re-renders only when something changed. During an adjustment-control drag the document keeps its committed params and the renderer substitutes the render-only override.

  The screen-space preview samples the cached composite below a visible, root-level, unclipped adjustment at the corresponding document texel. Screen-space rendering requires composite caching. Mask view, an active stroke, a pending stroke patch, and Free Transform all use document-space rendering. Any group or clipped sibling above the edited layer also requires document-space compositing, even when that sibling is hidden.

  - The single-adjustment preview works in both intermediate formats with the edited adjustment on its own or with one visible, unclipped pixel layer above it. Visible pixel layers must have integer offsets. A pixel layer with zero opacity or entirely outside the document can be skipped. This path supports masks and blend modes on the edited adjustment and following pixel layer.
  - The extended suffix preview uses `RGBA16F` to evaluate the edited adjustment and up to eight visible adjustment layers above it in one screen-space draw. Every participating layer must use an extended adjustment type, Normal blending, and no enabled mask. Hidden unclipped pixel and adjustment layers can be skipped, and there can be no contributing pixel layer in this suffix.

  The preview shader rounds each step's premultiplied output to the intermediate target's precision before evaluating the following layer. Unsupported shapes and multi-adjustment previews in the `RGBA8` fallback use exact document-space compositing from the edited layer upward, with the cached prefix reused when valid. Composite readback uses document-space rendering, including the active override during a drag. Committed renders use the same document-space compositor with the committed parameters.

  The cache key is the layer objects plus the identity tokens of the buffer arrays (valid because buffers are replaced, never mutated) plus version counters for the in-place stroke/transform preview textures; one document-sized pooled texture per document. Adjustment controls live-preview parameter changes without history and commit one undoable step per gesture. `Resampler` (`src/render/resampler.ts`, same standalone shape as `BrushEngine`) runs `resample.glsl.ts` on the GPU: `resampleTexture` returns a pooled texture the caller must release, `resample`/`resampleAlpha` take and return CPU pixels. Image and canvas operations (`src/core/document/imageOps.ts`: crop, image size, canvas size, rotate, flip, trim, reveal all) are pure functions returning `{ doc, buffers }` with only the changed buffers; `state/actions/imageOps.ts` sends a coherent snapshot to the image-operation worker and records its result as one undoable step (`commitImageOp`) if the source document and buffers still match. Free Transform uses GPU resampling for its live preview and a separate worker for lifting and exact CPU commit resampling on large layers.

- **Tools (`src/tools`):** each tool is `Tool { id; shortcut; cursor; onPointerDown/Move/Up(e, ctx); onKey?(e, ctx); optionsSchema }`. Tools change documents only through `ctx.actions` (store actions) so every change goes through history. `input.ts` converts `PointerEvent`s into `ToolPointer`s: document coordinates (via viewport and `devicePixelRatio`), `pressure` (pen: `PointerEvent.pressure`; mouse/touch: 1.0), `pointerType`, buttons, modifiers, timestamp, and expands `getCoalescedEvents()` so fast strokes keep every sample. Keys reach the active tool through `CanvasView` (capture phase, only when focus is on the canvas/body, no dialog or text field); `onKey` returns `true` to consume a key so global shortcuts skip it. Holding Space routes a gesture to Hand and holding Ctrl/Meta routes it to Move without changing the active tool. Modes that are not tools (Quick Mask) are menu-item modules, because every `src/tools/*.ts` must export a `tool`.
- **State (`src/state`):** a single zustand store (`store.ts` defines every top-level field once, including a generic `toolOptions: Record<toolId, unknown>` and the open dialog). Feature logic lives in `state/actions/<feature>.ts`; action modules are the only place that combines core ops with history pushes and dirty flags.
- **Self-registering modules (to keep features independent):** tools (`src/tools/*.ts`), menu items (`src/app/menu/items/*.ts`), dialogs (`src/app/dialogs/*Dialog.tsx`), overlay passes (`src/render/passes/*.pass.ts`) and test-harness modules (`src/test/harness/*.ts`) are collected with Vite `import.meta.glob` by their aggregator (`registry.ts`, `menuModel.ts`, `DialogHost.tsx`, `renderer.ts`, `harness.html`). Adding a feature adds files; it never edits an aggregator. Shortcuts are declared on the tool or menu item that owns them and collected into the single table by `shortcuts.ts`. Overlay passes may implement `subscribe(onChange)` to request frames on their own (marching ants, drag previews) and receive the Quick Mask buffer as `ctx.quickMask`.
- **IO (`src/io`):** Tauri supplies native dialogs and file bytes. Dedicated workers handle manual project save and thumbnail compositing, project open and recovery decoding, and image import and export. PNG and ZIP processing run on the worker, and image decode uses a worker-owned OffscreenCanvas for straight RGBA readback. Autosave snapshots the document and its immutable buffer references every 120 s per dirty document. The editor copies pixels in 2 MiB chunks and transfers the copies. The ordered recovery queue submits the returned archive to the atomic file-writing bridge, records the recovery entry, and deletes stale copies on save or clean close. The browser fallback takes ownership of disposable archives to avoid a second full copy.
- **UI (`src/app`):** layout, panels, dialogs, menus, shortcuts. Styling: `theme.css` holds only design tokens, base element rules and shared utilities; component styles live in a CSS file next to the component (e.g. `ui/ui.css`, `status/StatusBar.css`) and use tokens only. Menu items are data (`menuModel.ts`: id, label, shortcut id, enabled(state), run(actions)). Every keyboard shortcut lives in `shortcuts.ts` (`{ id, keys, context: 'global' | 'canvas' | 'dialog' | 'text-input' }`); a unit test fails on duplicate keys within one context. The canvas element's backing store is sized to CSS size × `devicePixelRatio` and re-sized on DPR changes.
- **Rust shell (`src-tauri`):** `tauri-plugin-dialog` for open/save pickers; custom commands `read_file`, `write_file_atomic` (create missing parent folders, write a unique temp file next to the target, fsync, rename), `remove_file` and `list_dir`; the frontend resolves the recovery folder with `appDataDir()` from `@tauri-apps/api/path`. No network plugins; the CSP allows no remote origins.

## 3. Data Models & API Contracts
```ts
// src/core/document/types.ts
export type LayerId = string;          // nanoid-style, unique per document
export type BufferId = string;
export type BlendMode =
  | 'normal' | 'multiply' | 'screen' | 'overlay' | 'soft-light' | 'hard-light'
  | 'darken' | 'lighten' | 'color-dodge' | 'color-burn' | 'difference' | 'exclusion';
export type GroupBlendMode = BlendMode | 'pass-through';   // 'pass-through' is valid on groups only

export interface LayerMask { buffer: BufferId; enabled: boolean; }   // 8-bit alpha, document-sized

interface LayerBase {
  id: LayerId; name: string; visible: boolean; locked: boolean;
  opacity: number;                     // 0..1
  mask: LayerMask | null;
  clipped: boolean;                    // true = clipped to the nearest unclipped sibling below (its base)
}
export interface PixelLayer extends LayerBase {
  kind: 'pixel';
  blendMode: BlendMode;
  buffer: BufferId;                    // RGBA8, straight (non-premultiplied) alpha in storage
  width: number; height: number;       // buffer size
  offsetX: number; offsetY: number;    // placement in document space
}
export type AdjustmentParams =
  | { type: 'hsl'; params: HslParams }
  | { type: 'curves'; params: CurvesParams }
  | { type: 'levels'; params: LevelsParams }
  | { type: 'exposure'; params: ExposureParams }
  | ExtendedAdjustment;
export interface AdjustmentLayer extends LayerBase { kind: 'adjustment'; blendMode: BlendMode; adjustment: AdjustmentParams; }
export interface GroupLayer extends LayerBase {
  kind: 'group';
  blendMode: GroupBlendMode;           // default 'pass-through'
  children: Layer[];                   // index 0 = bottom; max nesting depth 10
  collapsed: boolean;                  // UI only
}
export type Layer = PixelLayer | AdjustmentLayer | GroupLayer;

export interface Guide { id: string; axis: 'x' | 'y'; position: number }   // document px, may be fractional

export interface Document {
  id: string; name: string;
  width: number; height: number;       // 1..16384
  ppi: number;                         // metadata only, default 72
  layers: Layer[];                     // root of the layer tree, index 0 = bottom
  activeLayerId: LayerId | null;
  selectedLayerIds: LayerId[];         // multi-select in the Layers panel (includes activeLayerId)
  selection: Selection | null;
  guides: Guide[];
  guidesLocked: boolean;
  colorSpace: 'srgb-8';
}
```
Invariants (enforced in `ops.ts`/`validate.ts`): a layer with `clipped: true` must have an unclipped sibling below it in the same parent; the bottom child of any parent cannot be clipped; groups cannot be clipped in Phase 1 (they can be clipping bases); `pass-through` appears only on groups.

**Pixel & coordinate conventions:** document origin is the top-left corner; pixel `(x, y)` covers `[x, x+1) × [y, y+1)` and is sampled at its centre `(x+0.5, y+0.5)`. Transforms, resampling and selection rasterization all use this convention. Brush dabs, marquee/lasso edges and gradients are anti-aliased by coverage; Nearest Neighbour resampling and non-anti-aliased selections are exact at pixel centres.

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

`ExtendedAdjustment` is defined in [`src/core/adjustments/extended.ts`](../../src/core/adjustments/extended.ts). It stores `amount` for Contrast, Highlights, Shadows, Warmth and Tint (-100..100) and for Lux, Fade and Vignette (0..100). Split Tone stores `shadowHue` and `highlightHue` (0..360 degrees), and `shadowAmount` and `highlightAmount` (0..100).

**Compositing maths (normative; shared by `src/core/compositing/reference.ts` and the shaders):**
- **Colour values:** 8-bit channels are processed as floats in `[0,1]` in sRGB space, with no gamma linearisation (matching Photoshop's 8-bit default).
- **Alpha representation:** storage is straight alpha (RGBA8). On upload to the GPU, and inside the CPU reference, pixels become **premultiplied** floats. Intermediate render targets are `RGBA16F` (requires `EXT_color_buffer_float`; without it the app falls back to premultiplied `RGBA8` and shows a status warning). Un-premultiply as `c = a > 0 ? c_p / a : 0`. Export and readback convert back to straight alpha, rounding to nearest; a pixel whose alpha rounds to 0 stores colour 0.
- **Layer onto backdrop:** source colour `cs` (straight), source alpha `as = pixelAlpha · opacity · maskValue`, backdrop `(cb_p, ab)`, separable blend function `B` per W3C Compositing and Blending Level 1. The result is `co_p = cs·as·(1 − ab) + cb_p·(1 − as) + as·ab·B(cb, cs)` and `ao = as + ab·(1 − as)`.
- **Adjustment layer:** `ca = f(cb)` on the un-premultiplied backdrop, then `k = opacity · maskValue` and `co_p = lerp(cb_p, ab·B(cb, ca), k)`. Alpha is unchanged (`ao = ab`).
- **Isolated group** (any blend mode except `pass-through`): its children composite onto a transparent buffer, giving `(cg_p, ag)`. That buffer then composites onto the backdrop as one source with `cs = cg`, `as = ag · opacity · maskValue` and the group's blend mode. Adjustments inside therefore affect only content inside the group.
- **Pass Through group:** keep `before` = the backdrop, composite the children directly onto it to get `after`, then the result is `lerp(before, after, opacity · maskValue)` per pixel (premultiplied). With opacity 1 and no mask this is identical to ungrouping.
- **Clipping group** (base `L0` plus consecutive clipped siblings `L1..Ln` above it):
  1. Composite `L0` onto a transparent buffer with Normal blend, opacity 1 and its own mask.
  2. Composite each `Li` onto that buffer **alpha-preserving** (source-atop): `co_p = cb_p·(1 − as) + as·ab·B(cb, cs)`, `ao = ab`. Clipped adjustment layers follow the adjustment rule inside the buffer.
  3. Composite the buffer onto the backdrop with `L0`'s blend mode and `as = a_buffer · opacity(L0)`.

  A hidden base hides its whole clipping group.
- **Order:** children are processed bottom to top; hidden layers are skipped; an empty or fully transparent result is a valid transparent buffer.

**Project file `.pvs`:** a ZIP archive written and read with `fflate` in the frontend:
```text
manifest.json          # { format: "pvs", version: 1, app: "PV Station <semver>",
                       #   document: { ...Document without pixel data... },
                       #   buffers: { [BufferId]: { path, kind: "rgba8" | "alpha8", width, height } } }
buffers/<BufferId>.png # RGBA PNG for pixel layers, greyscale PNG for masks
thumbnail.png          # max 256 px on the longest side
```
Loading validates the manifest (`validate.ts`) before touching state: a `version` above 1 is an error, and a missing buffer file is an error that names the file. The v1 manifest validates all 13 adjustment types and their parameter ranges, and existing v1 files remain readable. The manifest stores the full layer tree (groups with `children`, `clipped` flags), `guides`, `guidesLocked` and `ppi`. PNG entries are stored in the ZIP without extra compression (PNG is already compressed); `manifest.json` is deflated. Placed images are embedded as normal pixel buffers; there are no external links. Recovery copies use the same format. The format stays at `version: 1` until the first public release; after that, any breaking change bumps the version and older versions stay readable.

**Rust commands (`src-tauri/src/commands/files.rs`):**
```rust
#[tauri::command] async fn read_file(path: String) -> Result<tauri::ipc::Response, String>;   // raw bytes
#[tauri::command] async fn write_file_atomic(request: tauri::ipc::Request<'_>) -> Result<(), String>;
//   body = raw bytes, header `x-path` = encodeURIComponent(path); creates missing parent folders,
//   writes `<name>.tmp-<16 hex>` in the same folder, fsync, rename over the destination
#[tauri::command] async fn remove_file(path: String) -> Result<(), String>;
#[tauri::command] async fn list_dir(path: String) -> Result<Vec<String>, String>;   // regular-file names, sorted
```
Errors are fixed labels (`not-found`, `permission-denied`, `io-error`, and `bad-request` for a missing or malformed `x-path` header / non-raw body), never paths or raw OS strings. Only `src/io/native.ts` calls these commands; outside Tauri it uses an in-memory file system with the same semantics (used by e2e).

**Tool contract (`src/tools/types.ts`):** `ToolContext = { doc; viewport; view: { viewport; setViewport }; renderer; actions: { store; commit(command) }; colors; options }`; `onActivate/onDeactivate` receive a smaller `ToolActivationContext` (document may be null); pointer events carry document-space coordinates, buttons, modifiers and pressure (default 1).

**Fill pipeline:** Edit > Fill/Stroke, Gradient and Paint Bucket share one path in `state/actions/fill.ts`: resolve the paint target (layer or mask), build a coverage mask (selection alpha, flood fill or stroke band from `core/selection/morphology.ts`), composite a `BlockFill` (`solid` or `gradientLinear`/`gradientRadial`) through `render/shaders/fill.glsl.ts` via `Renderer.fillPixels(block, coverage, fill)` (GPU engine injected from the app layer; `core/fill/*` CPU references are the fallback and the test oracle), and record one pixel step.

**Move:** with a selection, Move lifts the selected pixels into a float that follows drags and arrow nudges without history; the float is committed as one `Move Selection` step on Enter, tool switch, another key or edit, or a click outside the canvas, and Esc restores the original.

## 4. Shared / High-Contention Files
Edit these serially, or touch only the symbols your issue owns:
- `package.json`, `package-lock.json`: dependency and script changes (one issue at a time). `lint` and `format` scripts list project paths explicitly (`src e2e "*.ts" ...`); a new top-level source folder must be added to them.
- `src/core/document/types.ts`: the central model; extend only in dedicated issues.
- `src/state/store.ts`: top-level fields are defined once by the store issue; later features keep their state in `toolOptions` or in the document.
- `src/state/actions/<feature>.ts`, `src/app/menu/items/<feature>.ts`: owned by the feature that creates them; later edits are scheduled against that feature.
- `src/app/Workspace.tsx`: created once with all slots (stub components); never edited by feature work.
- Aggregators (`src/tools/registry.ts`, `src/app/menu/menuModel.ts`, `src/app/dialogs/DialogHost.tsx`, `src/app/shortcuts.ts`): created once; features add modules instead of editing them.
- `src/render/compositor.ts`, `src/render/shaders/composite.glsl.ts`, `src/render/shaders/adjustments.glsl.ts`: blend and adjustment passes are added in separate, scheduled issues.
- `src/core/compositing/reference.ts`: grows with groups/clipping in dedicated issues, scheduled with the matching GPU issues.
- `src/core/document/tree.ts`: layer-tree helpers used by every layer feature.
- `src/app/dock/LayersPanel.tsx`, `src/app/dock/LayerRow.tsx`: layers, masks, adjustments, groups and clipping all touch them; schedule serially.
- `src/render/renderer.ts`, `src/render/brushEngine.ts`, `src/render/shaders/fill.glsl.ts`, `src/io/fileActions.ts`, `src/core/document/imageOps.ts`: extended by several features in a scheduled order.
- `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, `src-tauri/src/lib.rs`: plugin and command registration.
- `.github/workflows/ci.yml`.
