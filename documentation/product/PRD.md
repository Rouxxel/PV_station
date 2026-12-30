# Product Requirements Document (PRD)

> Scope of this PRD: **Phase 1 — Core Editor** of PV Station. Later phases are listed in §5 for orientation only and enter this PRD as delta PRDs, one phase at a time. Visual design is specified in [`../design/AESTHETICS.md`](../design/AESTHETICS.md); technical contracts (data model, compositing maths, file format, history) in [`../architecture/ARCHITECTURE.md`](../architecture/ARCHITECTURE.md).

## 1. Problem & Goal
PV Station is a desktop image editor (Windows first, code kept portable to macOS/Linux) for people who already think in Photoshop terms: layers, groups, masks, clipping, blend modes, adjustment layers. Long term it adds swappable local AI models and bring-your-own-key cloud fallback; those features only work well on top of a fast, exact, non-destructive editing core with pixel-accurate masks, so Phase 1 builds that core and nothing else.

Phase 1 delivers a Tauri desktop app with a Photoshop-familiar workspace, a GPU (WebGL2) compositor that stays at 60 fps on 4K documents on integrated graphics, layer groups, clipping masks and editable text layers, a core non-AI toolset with fills, gradients and flood-fill selection, image-wide operations (image size, canvas size, rotate, trim), guides and snapping, thirteen adjustment layer types (four core plus nine from the Extended Adjustments & Looks delta), undo/redo, autosave with crash recovery, and an own non-destructive project format (`.pvs`) plus PNG/JPEG/WebP import and PNG/JPEG export. Pixel data is 8-bit RGBA in sRGB.

## 2. Core User Flows & Features

### 2.1 Workspace & documents
- **Workspace shell:** Top menu bar (`File`, `Edit`, `Image`, `Layer`, `Select`, `Filter`, `AI`, `View`, `Window`) with a context-sensitive tool options bar below it; left toolbar; tabbed document canvas in the centre; right dock with Properties/Adjustments and Layers panels; bottom status bar with zoom %, document dimensions, PPI and colour mode (`8-bit sRGB`). The `Filter` menu includes Sharpen and Grain. Blur and the current `AI` items are disabled with the label "Coming in a later phase". Panels can be shown/hidden from `Window`. The look follows `documentation/design/AESTHETICS.md`: Carbon (dark, default) and Lab (light) themes, switchable under `View > Theme` and remembered between launches.
- **High-DPI & input:** The UI follows Windows display scaling (100–200 %). The canvas renders at device-pixel resolution, so 100 % zoom shows one image pixel per physical screen pixel. Mouse, touchpad and pen (Windows Ink) all work; pen pressure is supported as described under Brush/Eraser. Every panel control is reachable and operable by keyboard. No two actions share a keyboard shortcut.
- **Documents:** `File > New` creates a document from width/height (1–16384 px each), PPI (default 72) and a background (white, black, transparent). Several documents can be open as tabs; closing a tab with unsaved changes asks Save / Don't Save / Cancel. The window title and tab show `*` when there are unsaved changes.
- **Coordinates:** The canvas origin is the top-left corner, units are pixels, rulers and numeric fields show pixels. PPI is metadata only (it never changes pixels by itself) and is written to exported PNG/JPEG files.

### 2.2 Files, autosave & recovery
- **Import & export:** `File > Open` opens PNG, JPEG or WebP as a new single-layer document, or a `.pvs` project. `File > Place` embeds an image file as a new pixel layer centred on the canvas at its native pixel size and immediately starts a Free Transform session (Esc keeps it untransformed); the file's pixels are copied into the project, so the original file is not needed later. `File > Export` writes the flattened visible result as PNG (with alpha) or JPEG (quality 1–100, alpha composited on white). Unsupported or corrupt files show an error dialog naming the file and leave open documents untouched.
- **Project format (`.pvs`):** `File > Save` / `Save As` writes the full non-destructive state: layer tree (groups, order, names, visibility, lock, opacity, blend mode, clipping), layer masks, adjustment layer parameters, guides, document size, PPI and a thumbnail. Re-opening a saved project restores an identical document (same layer metadata, pixel-identical layer and mask contents). Saves are atomic: a failed or interrupted save never corrupts the previous file. Files declare a format version; opening a newer unknown version shows an error instead of guessing.
- **Autosave & crash recovery:** Every 2 minutes, each document with unsaved changes is written to a recovery copy in the app's data folder (never over the user's file). Recovery copies are deleted when the document is saved or closed without saving. If the app starts and finds recovery copies (crash, power loss, killed process), it lists them with document name and timestamp and offers Restore / Discard per document. Restored documents open as unsaved.

### 2.3 Layers, groups, clipping & masks
- **Layers panel:** Create, duplicate, delete, rename (double-click), reorder (drag, including into and out of groups), toggle visibility, lock (no edits allowed), set opacity (0–100 %) and blend mode, merge down, merge visible, flatten image. Multi-select with `Ctrl`-click and `Shift`-click for move, delete, duplicate, lock, hide and group. Blend modes: Normal, Multiply, Screen, Overlay, Soft Light, Hard Light, Darken, Lighten, Color Dodge, Color Burn, Difference, Exclusion. The active layer is highlighted; thumbnails update after edits.
- **Layer groups:** `Layer > Group Layers` (`Ctrl+G`) groups the selected layers, `Ungroup` (`Ctrl+Shift+G`) dissolves a group, `New Group` creates an empty one. Groups nest up to 10 levels, collapse/expand in the panel, and have visibility, lock, opacity, a layer mask and a blend mode. Groups default to **Pass Through** (children blend with everything below as if ungrouped; adjustment layers inside affect everything below). Any other group blend mode, including **Normal**, isolates the group: its children are composited on their own first, and adjustment layers inside affect only layers below them within the group.
- **Clipping masks:** `Layer > Create Clipping Mask` (`Ctrl+Alt+G`, or `Alt`-click the line between two layers) clips a layer to the nearest unclipped layer below it, its base. Several consecutive layers can clip to the same base. Clipped layers are visible only where the base is visible (base pixels × base mask). A clipped adjustment layer affects only its base and the layers clipped below it. Clipped layers show an indent and a clip glyph in the Layers panel. The base's opacity, mask and blend mode apply to the whole clipping group.
- **Layer masks:** Add a mask to a pixel layer, adjustment layer or group (reveal all, hide all, or from the current selection), paint on it with Brush/Eraser/Gradient/Fill in greyscale, toggle mask enabled, invert, delete, apply. `Alt`-click on the mask thumbnail shows the mask alone.
- **Editable text layers:** Choose `Layer > New > Text Layer`, then edit the text, font, size, color, alignment and optional background box in Properties. Apply the changes together in one undo step. Projects preserve both the editable text and its rendered pixels, and still exports use those pixels when the layer is visible. Properties reports missing fonts, and new rendering uses the bundled Space Grotesk fallback. Locked layers reject edits. To paint, fill, filter, transform or apply a mask to the text pixels, choose `Layer > Rasterize Text`. Rasterizing keeps the rendered pixels and can be undone. Separate mask edits, whole-layer moves and canvas reframing remain available. Rotation, flipping, image resampling and any crop or trim that would cut text pixels require rasterizing the affected text first.

### 2.4 Adjustments
- **Adjustment layers:** Non-destructive HSL (master + per-hue-range hue/saturation/lightness), Curves (RGB master + per-channel, up to 16 points), Levels (input black/white/gamma, output black/white, per channel) and Exposure (exposure, offset, gamma), and — per the Extended Adjustments & Looks delta — Contrast, Highlights, Shadows, Lux (smart tonal balance), Warmth, Tint, Split Tone, Fade and Vignette. Each affects the layers below it within its scope (whole document, isolated group, or clipping group, see §2.3), supports opacity, blend mode and a mask, and its controls in the Properties panel update the canvas live while dragging.

#### Extended adjustment controls and defaults

All strengths default to 0 (identity). The adjustment changes straight RGB, preserves alpha and rounds only when writing RGBA8. Tone weights use Rec. 709 luminance of the input channel values.

| Adjustment | Controls and ranges | Behavior |
| --- | --- | --- |
| Contrast | Amount −100 to +100 | Expands or contracts each channel around the 50% midpoint. |
| Highlights | Amount −100 to +100 | Shifts RGB toward black or white by up to 30% of the available headroom, weighted by squared luminance. |
| Shadows | Amount −100 to +100 | Shifts RGB toward black or white by up to 30% of the available headroom, weighted by squared inverse luminance. |
| Lux | Amount 0 to 100 | Lifts shadows, adds midtone contrast and vibrancy, and rolls off highlights. The mapping is deterministic and preserves the black and white endpoints. |
| Warmth | Amount −100 to +100 | Moves between cooler blue and warmer red, with green compensating for luminance before channel clipping. |
| Tint | Amount −100 to +100 | Moves from green to magenta, balancing luminance before channel clipping. |
| Split Tone | Shadow hue and highlight hue 0° to 360° (defaults 220° and 45°). Shadow and highlight amounts independently 0 to 100. | Blends luma-balanced hue offsets weighted toward the respective tonal ranges. Both weights taper to zero at pure black and white. |
| Fade | Amount 0 to 100 | Lifts black by up to 25% of the channel range, with a quadratic falloff that leaves white unchanged. |
| Vignette | Amount 0 to 100 | Darkens smoothly outside the central half-radius ellipse fitted to the document. Darkening reaches the chosen strength at the ellipse boundary and beyond. Coordinates are normalized at document pixel centers. |

### 2.5 Tools
- **Move:** drags layer content (or the selected pixels when a selection exists); arrow keys nudge 1 px, `Shift`+arrow 10 px; snaps per §2.7.
- **Free Transform (`Ctrl+T`):** scale, rotate, flip with handles, plus numeric X, Y, W, H (px or %), angle and an interpolation choice (Nearest Neighbour, Bilinear, Bicubic) in the options bar. While the session is open, every change re-samples from the untouched original pixels, so repeated adjustments never degrade quality. Enter commits (pixels are re-sampled once and replaced), Esc cancels. Transforms are destructive on commit in Phase 1.
- **Rectangular & Elliptical Marquee, Lasso (freehand and polygonal):** new/add/subtract/intersect modes, feather (0–250 px), anti-alias toggle (default on), fixed ratio/size for marquees.
- **Magic Wand:** selects pixels similar to the clicked pixel; tolerance 0–255, contiguous on/off, anti-alias, sample current layer or all layers; supports the selection modes.
- **Brush:** size (1–2500 px), hardness, opacity, flow, colour, and shape. The default Round uses adjustable Hardness. Soft Round uses 50% hardness. Hard Round and Square have a one-pixel antialiased edge. Brush and Eraser share the shape for the session and remember their own values for the other options. Each stroke is one undo step and uses the shape chosen when it starts. With a pen, size and/or opacity follow pressure (two toggles in the options bar; mouse input counts as full pressure). Strokes are smooth at any pointer speed.
- **Eraser:** same options; erases to transparency on pixel layers and to black on masks.
- **Paint Bucket:** fills similar contiguous (or all similar) pixels with the foreground colour; tolerance, anti-alias, opacity, blend mode, sample current layer or all layers.
- **Gradient:** linear and radial; foreground→background or foreground→transparent; reverse; opacity and blend mode; works on pixel layers and masks and respects the selection. Drag defines start and end; `Shift` constrains to 45° steps.
- **Eyedropper:** samples into the foreground colour (`Alt`-click: background); sample size Point, 3×3, 5×5 or 11×11 average; sample All Layers (default) or Current Layer.
- **Crop:** handles plus numeric W/H, Enter commits, Esc cancels; crops the whole document, optionally deleting or keeping cropped pixels outside the canvas.
- **Hand** (also `Space`-drag) and **Zoom** (click/`Alt`-click, `Ctrl +/-`, `Ctrl 0` fit, `Ctrl 1` 100 %).
- **Colours:** foreground/background swatches with swap (`X`) and reset (`D`); the colour picker accepts hex (`#RRGGBB`), RGB 0–255 and HSB, and shows the previous and new colour.
- Each tool has a Photoshop-standard shortcut letter.

### 2.6 Selection, fill & Quick Mask
- **Selection commands:** `Select > All / Deselect / Reselect / Inverse`; `Select > Modify > Expand / Contract` (1–100 px), `Smooth` (1–100 px radius), `Feather` (0–250 px), `Border` (1–200 px); marching-ants outline. Brush, Eraser, Fill, Gradient, Paint Bucket and Move respect the active selection.
- **Fill & Stroke:** `Edit > Fill` (`Shift+F5`) fills the selection (or the whole layer) with foreground, background, a picked colour, black, white or 50 % grey, with opacity and blend mode. `Edit > Stroke` strokes the selection edge with 1–250 px inside, centre or outside, in a chosen colour. Both work on pixel layers and masks.
- **Quick Mask (`Q`):** shows the selection as a red overlay that can be painted with Brush/Eraser/Gradient/Fill and converted back to a selection.

### 2.7 Image operations, guides & snapping
- **Image menu:** `Image Size` (W/H in px or %, constrain proportions, resample Nearest Neighbour / Bilinear / Bicubic, PPI field), `Canvas Size` (new W/H or relative, 9-point anchor, extension colour transparent/foreground/background/white/black), `Rotate 90° CW / 90° CCW / 180°`, `Flip Canvas Horizontal / Vertical`, `Trim` (transparent pixels or top-left colour, per side) and `Reveal All` (grow the canvas to show all layer pixels).
- **Guides:** drag from the rulers to create horizontal/vertical guides; drag to move, drag back onto a ruler to delete; `View > New Guide` (numeric position), `Lock Guides`, `Clear Guides`, `Show Guides` (`Ctrl+;`). Guides are saved in the project.
- **Snapping:** `View > Snap` (`Ctrl+Shift+;`) toggles snapping of Move, Free Transform, Marquee, Crop, Gradient and guide dragging to guides, canvas edges and centre, layer bounds and selection edges, within 6 screen pixels.

### 2.8 History
- **Undo/redo:** Every document-changing action (painting, fills, gradients, transforms, image operations, layer/group/clipping/mask operations, adjustment parameter commits, guide changes, crop) is undoable with `Ctrl+Z` / `Ctrl+Shift+Z`. History is linear (no branching). Live slider drags and whole brush strokes commit as one step each. Each document keeps at least 50 steps within its memory budget; when a step must be dropped to stay within budget, the oldest steps go first and the status bar shows the remaining history count.
- **Rulers & view:** Toggle rulers (`Ctrl+R`) in pixels; pan and zoom (1 %–3200 %) around the cursor; pixel grid not required.

## 3. Explicit Non-Goals (Out of Scope)
- Any AI feature and the Models & Providers / BYOK / privacy features (Phases 2–3, see §5).
- Retouching tools (Clone Stamp, Healing/Spot Healing, Dodge, Burn, Sponge, Smudge), filters (blur, ...), Select & Mask / Refine Edge, saving selections as alpha channels, Smart Objects and linked placed files, Pen paths, Shape tools, History panel, layer comps, colour labels and layer search (Phase 1.5).
- Pen tilt and rotation (pressure only in Phase 1).
- White Balance, Color Grading and LUT adjustments; 16-bit/float pipelines; CMYK; ICC colour management beyond treating all pixels as sRGB; PSD/TIFF/RAW/HEIC formats (Phase 4).
- WebGPU rendering path (WebGL2 only in Phase 1).
- macOS and Linux builds in CI and signed/notarized installers; auto-update.
- Video, multi-user features, telemetry, any network access at runtime.

## 4. Global Success Criteria
All performance criteria are measured on the reference machine (Intel Iris Xe, 16 GB RAM, Windows, 100 % display scaling) with the project benchmark (`npm run bench`).

**Frame-time measurement method:** frame times are rAF timestamp intervals in headed Chromium, which quantize to the display interval with small scheduling jitter — even an idle application's measured intervals cannot beat this instrument floor. The benchmark measures the floor (idle rAF p95, no input) in the same run. A frame-time row passes when it meets the strict ≤ 16.7 ms bar or lands within 1 ms — the instrument's demonstrated noise band — of that run's floor, taken as the worse of two measurements (idle at start, loaded after the gesture phase): at a vsync-quantized 60 Hz display, consistent per-frame work over one interval appears as multi-frame (33+ ms) misses rather than sub-millisecond excesses, so a row at the floor carries no measurable per-frame product work. The benchmark validates the measurement environment itself: if either floor measurement leaves the vsync regime (> 25 ms — display asleep, bench window occluded, machine loaded), frame-time rows are not interpretable and the run must be repeated with the display awake, the window visible and the machine quiet rather than read as a product result.
- **Compositing performance:** A 3840×2160 document with 10 pixel layers (mixed blend modes, 2 with masks), 1 Normal group and 1 Pass Through group, 1 clipping group and 3 adjustment layers renders pan, zoom and live adjustment-slider drags with p95 frame time ≤ 16.7 ms.
- **Painting performance:** Painting with a 300 px soft brush on a layer of that document keeps p95 frame time ≤ 16.7 ms, and painted pixels appear no later than the frame after the pointer event that produced them.
- **Open speed & memory:** Opening a 3840×2160 PNG shows the first rendered frame within 2 s, and the app's memory grows by at most 400 MB while doing so.
- **Rendering correctness:** For every blend mode, adjustment type, group mode (Normal, Pass Through) and clipping, GPU output matches the CPU reference implementation within ±2/255 per channel (automated tests). Fixtures include fully transparent pixels, alpha 1/255 and 254/255, transparent layer edges, extreme Curves (all points at 0 or 255), Levels with input black one step below input white, and Exposure at ±20 EV.
- **Resampling & selection correctness:** Image Size, Free Transform and Rotate outputs match CPU reference resamplers within ±2/255; flood fill, Expand/Contract/Smooth/Border and anti-aliased marquee edges match reference masks exactly (automated tests).
- **Round-trip:** Save → close → reopen of a `.pvs` project yields an identical layer tree, metadata and guides and pixel-identical layer and mask data (automated test). Exported PNG equals the on-screen composite within ±1/255.
- **History:** Every operation listed in §2 can be undone and redone (automated test per operation). On a 4K document, 50 brush strokes followed by 10 full-canvas operations (Fill, Image Size, Rotate) all remain undoable while the app stays under 4 GB RAM.
- **Idle autosave responsiveness:** A background autosave of the same 4K reference document completes and records a recovery entry without any main-thread task exceeding 50 ms. The CI benchmark observes Chromium Long Tasks for the complete save interval in a single headless browser with the editor idle. It checks the probe against actual fixture preparation before starting the save. The headed GPU benchmark also tests menu and tool input during autosave.
- **Recovery:** An automated test edits a document, simulates a crash after an autosave, restarts the recovery flow and restores the document to the autosaved state with pixel-identical layers.
- **Shortcuts:** All shortcuts come from one table; an automated test fails if two actions share a shortcut in the same context.
- **Delivery:** CI on `main` is green (typecheck, lint, unit, GPU-in-browser tests, Rust checks) and produces a Windows installer artifact from `npm run tauri build`.
- **Privacy:** The Phase 1 app makes no network requests at runtime (Tauri CSP and capabilities allow no remote origins).

## 5. Roadmap After Phase 1 (orientation only — not in scope, no work items are created from this section)
| Phase | Theme | Capabilities |
| --- | --- | --- |
| **1.5** | Craft & retouching | Clone Stamp, Healing/Spot Healing, Dodge/Burn/Sponge, Smudge; Blur filter; Select & Mask (refine edge, output to mask/layer); alpha channels; Smart Objects and linked files; Pen paths and Shape layers; History panel; pen tilt; colour labels and layer search. |
| **2** | Models hub & BYOK | Models & Providers screen (task routing, local model catalog with verified resumable downloads and folder scan, VRAM load/unload), ONNX Runtime tier, OS-keychain vault for API keys, 2 local AI tasks (e.g. background removal, upscale) + 1 cloud fallback, AI layers with re-runnable generation metadata. |
| **3** | Relight & guardrails | Headless ComfyUI sidecar, relighting/harmonize/generative fill, per-slot routing with local→cloud fallback on OOM, offline kill switch, cloud-call confirmation, engine & VRAM badge. |
| **4** | Colour & pro pipeline | 16-bit/float linear pipeline, ICC profiles, White Balance / Color Grading / LUTs, PSD and TIFF import/export, macOS/Linux builds, WebGPU path. |
| **v2+** | Video | Timeline, frame-consistent masking, temporal AI. |

## Delta: Extended Adjustments & Looks (2026-12-22)
User-approved scope addition: nine new non-destructive adjustment layer types and two new Filter menu operations.

- **New adjustment layer types:** Contrast, Highlights, Shadows, Lux (smart tonal balance — lifts shadows, protects highlights, boosts midtone contrast and vibrancy through deterministic tone mapping; no AI), Warmth (temperature), Tint (green–magenta), Split Tone (highlight/shadow tinting), Fade (lifted blacks / matte look), Vignette (edge darkening).
- **Sharpen and Grain** apply to the active visible, unlocked pixel layer outside Quick Mask. With a selection, the result is blended by its document-space coverage. Alpha is preserved. Each successful edit is one exact undo/redo step, and cancelling leaves the layer unchanged.
- **Sharpen** uses an unsharp mask with an alpha-weighted box blur that repeats the nearest pixel at the layer edge. Amount is 0–500% (default 100%), radius is 1–32 px (default 2 px), and threshold is 0–255 RGB levels (default 2). All controls use whole values. Detail at or below the threshold is left unchanged per channel.
- **Grain** adds monochromatic film grain. Amount is 0–100% (default 25%) and size is 1–8 px (default 1 px), both in whole steps. At 100% the sampled offset is up to 64 RGB levels. Size sets the spacing between bilinearly interpolated noise samples. A fresh unsigned 32-bit seed is chosen when the dialog opens and reused if Apply is retried. The same input, seed and settings produce the same bytes, with noise anchored in layer coordinates. Undo and redo restore the exact stored bytes.
- **4K filter budget** is under 1 s from Apply to the first canvas draw containing the result. Three default-setting runs per filter on one opaque 3840 × 2160 layer with no selection took 684–726 ms for Sharpen and 350–368 ms for Grain in headed Chromium on an Intel Core i7-1255U with Iris Xe. The longest animation-frame gap through the draw was 67 ms (50 ms for Grain), with a 16.84 ms idle p95. Filter calculations run on a CPU worker. These timings include buffer transfer, history commit, texture upload and canvas draw submission.
- Every new adjustment type follows the established pipeline: CPU reference maths, GPU shader with ±2/255 parity, properties-panel controls, one undoable commit per parameter drag. Filter operations follow the image-operations pattern.
- Sharpen and Grain move from the Phase 1.5 non-goal list into scope; the general Color Grading workflow remains Phase 4 — these are concrete named adjustments, not the grading pipeline.
