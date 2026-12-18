# Product Requirements Document (PRD)

> Scope of this PRD: **Phase 1 — Core Editor** of PV Station. Later phases (AI models hub, BYOK cloud providers, relighting, privacy rules, video) enter this PRD as delta PRDs, one phase at a time. Visual design is specified in [`../design/AESTHETICS.md`](../design/AESTHETICS.md).

## 1. Problem & Goal
PV Station is a desktop image editor (Windows first, code kept portable to macOS/Linux) for people who already think in Photoshop terms: layers, masks, blend modes, adjustment layers. Long term it adds swappable local AI models and bring-your-own-key cloud fallback; those features only work well on top of a fast, exact, non-destructive editing core with pixel-accurate masks, so Phase 1 builds that core and nothing else.

Phase 1 delivers a Tauri desktop app with a Photoshop-familiar workspace, a GPU (WebGL2) compositor that stays at 60 fps on 4K documents on integrated graphics, a core non-AI toolset, four adjustment layer types, undo/redo, and an own non-destructive project format (`.pvs`) plus PNG/JPEG import and export. Pixel data is 8-bit RGBA in sRGB.

## 2. Core User Flows & Features
- **Workspace shell:** Top menu bar (`File`, `Edit`, `Image`, `Layer`, `Select`, `Filter`, `AI`, `View`, `Window`) with a context-sensitive tool options bar below it; left toolbar; tabbed document canvas in the centre; right dock with Properties/Adjustments and Layers panels; bottom status bar with zoom %, document dimensions and colour mode (`8-bit sRGB`). `Filter` and `AI` menus are present but their items are disabled with the label "Coming in a later phase". Panels can be shown/hidden from `Window`. The look follows `documentation/design/AESTHETICS.md`: Carbon (dark, default) and Lab (light) themes, switchable under `View > Theme` and remembered between launches.
- **Documents:** `File > New` creates a document from width/height (1–16384 px each) and a background (white, black, transparent). Several documents can be open as tabs; closing a tab with unsaved changes asks Save / Don't Save / Cancel. The window title and tab show `*` when there are unsaved changes.
- **Import & export:** `File > Open` opens PNG, JPEG or WebP as a new single-layer document, or a `.pvs` project. `File > Place` adds an image file as a new pixel layer centred on the canvas. `File > Export` writes the flattened visible result as PNG (with alpha) or JPEG (quality 1–100, alpha composited on white). Unsupported or corrupt files show an error dialog naming the file and leave open documents untouched.
- **Project format (`.pvs`):** `File > Save` / `Save As` writes the full non-destructive state: layer stack, order, names, visibility, lock, opacity, blend mode, layer masks, adjustment layer parameters, document size and a thumbnail. Re-opening a saved project restores an identical document (same layer metadata, pixel-identical layer and mask contents). Saves are atomic: a failed or interrupted save never corrupts the previous file. Files declare a format version; opening a newer unknown version shows an error instead of guessing.
- **Layers panel:** Create, duplicate, delete, rename (double-click), reorder (drag), toggle visibility, lock (no edits allowed), set opacity (0–100 %) and blend mode, merge down, flatten image. Blend modes: Normal, Multiply, Screen, Overlay, Soft Light, Hard Light, Darken, Lighten, Color Dodge, Color Burn, Difference, Exclusion. The active layer is highlighted; thumbnails update after edits.
- **Layer masks:** Add a mask to a pixel or adjustment layer (reveal all, hide all, or from the current selection), paint on it with Brush/Eraser in greyscale, toggle mask enabled, invert, delete, apply. Alt-click on the mask thumbnail shows the mask alone.
- **Adjustment layers:** Non-destructive HSL (master + per-hue-range hue/saturation/lightness), Curves (RGB master + per-channel, up to 16 points), Levels (input black/white/gamma, output black/white, per channel) and Exposure (exposure, offset, gamma). Each affects all layers below it, supports opacity, blend mode and a mask, and its controls in the Properties panel update the canvas live while dragging.
- **Tools:** Move (drag layer content; with a selection, move the selected pixels), Free Transform (`Ctrl+T`: scale, rotate, flip, with handles; Enter commits, Esc cancels), Rectangular and Elliptical Marquee, Lasso (freehand and polygonal), Brush (size, hardness, opacity, flow, colour), Eraser (same options; erases to transparency on pixel layers, to black on masks), Eyedropper (samples the composited image into the foreground colour), Crop (handles, Enter commits, Esc cancels; crops the whole document), Hand (also Space-drag) and Zoom (click/alt-click, `Ctrl +/-`, `Ctrl 0` fit, `Ctrl 1` 100 %). Foreground/background colour swatches with swap (`X`) and reset (`D`) and a colour picker. Each tool has a Photoshop-standard shortcut letter.
- **Selection & Quick Mask:** Selections support new/add/subtract/intersect modes and feather; `Select > All / Deselect / Inverse`; marching-ants outline. Quick Mask (`Q`) shows the selection as a red overlay that can be painted with Brush/Eraser and converted back to a selection. Brush, Eraser and Move respect the active selection.
- **Undo/redo:** Every document-changing action (painting, transforms, layer and mask operations, adjustment parameter commits, crop) is undoable with `Ctrl+Z` / `Ctrl+Shift+Z`, at least 50 steps per document. Live slider drags commit as one history step.
- **Rulers & view:** Toggle rulers (`Ctrl+R`) in pixels; pan and zoom (1 %–3200 %) around the cursor; pixel grid not required.

## 3. Explicit Non-Goals (Out of Scope)
- Any AI feature: AI Object Select, Remove Background, Harmonize, Relight, Generative Fill, AI Studio panel, inpainting, upscaling (Phase 2/3).
- Models & Providers screen, local model downloads/ONNX/ComfyUI, BYOK cloud providers, OS keychain vault, offline kill switch, engine/VRAM badge (Phase 2/3).
- PSD import or export; TIFF/RAW/HEIC formats.
- Clone Stamp, Healing, Dodge/Burn, Shape and Text tools; White Balance and Color Grading adjustments; filters (blur, sharpen, ...).
- 16-bit/float pipelines, CMYK, ICC colour management beyond treating all pixels as sRGB.
- WebGPU rendering path (WebGL2 only in Phase 1).
- macOS and Linux builds in CI and signed/notarized installers; auto-update.
- Video, multi-user features, telemetry, any network access at runtime.

## 4. Global Success Criteria
- **Performance:** On the reference machine (Intel Iris Xe, 16 GB RAM, Windows), a 3840×2160 document with 10 pixel layers (mixed blend modes, 2 with masks) and 3 adjustment layers renders pan, zoom and live adjustment-slider drags with p95 frame time ≤ 16.7 ms, measured by the project benchmark (`npm run bench`).
- **Open speed:** Opening a 3840×2160 PNG shows the first rendered frame within 2 s on the reference machine.
- **Rendering correctness:** For every blend mode and adjustment type, GPU output matches the CPU reference implementation within ±2/255 per channel on the test fixtures (automated test).
- **Round-trip:** Save → close → reopen of a `.pvs` project yields identical layer metadata and pixel-identical layer and mask data (automated test). Exported PNG equals the on-screen composite within ±1/255.
- **History:** Every operation listed in §2 can be undone and redone (automated tests per operation); 50-step history holds for a 4K document without the app exceeding 4 GB RAM.
- **Delivery:** CI on `main` is green (typecheck, lint, unit, GPU-in-browser tests, Rust checks) and produces a Windows installer artifact from `npm run tauri build`.
- **Privacy:** The Phase 1 app makes no network requests at runtime (Tauri CSP and capabilities allow no remote origins).
