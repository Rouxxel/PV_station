# Product Requirements Document (PRD): Hybrid Local/BYOK AI Image Editor

* **Status:** Draft v1.0 (Personal / Non-Commercial)
* **Target Platforms:** Desktop (Windows, macOS, Linux)
* **Primary Scope:** Image editing only (video deferred to future roadmap)
* **Architecture Philosophy:** Photoshop-familiar workspace + swappable local models + Bring-Your-Own-Key (BYOK) third-party fallback

---

## 1. Overview & Problem Statement

Standard one-shot AI image generators frequently struggle with photographic composites—especially lighting mismatches, directional shadows, rim light, and identity preservation. At the same time, pure cloud editors lock users into subscriptions and send private images off-device, while pure local tools often require heavy GPUs or steep node-graph learning curves.

This project defines a **desktop image editor** that combines:
1. Instant, non-destructive traditional editing (layers, masks, blend modes, Hue/Saturation, Curves, Dodge/Burn).
2. Swappable local AI models (ONNX + headless ComfyUI/diffusion runners) with hardware-aware VRAM management.
3. User-supplied third-party API keys (BYOK) for heavy tasks, fallback execution, or capabilities not available locally.

---

## 2. Goals & Non-Goals

### Goals (v1)
* Deliver a Photoshop-familiar desktop UI so existing editors have minimal onboarding friction.
* Support non-destructive AI edits stored as editable layers with masks and generation metadata.
* Provide a dedicated **Models & Providers** management screen for downloading, scanning, swapping, and routing local and cloud models per capability.
* Enforce strict privacy controls (offline kill switch, cloud-call confirmation, OS keychain storage for API keys).

### Non-Goals (v1)
* Commercial SaaS billing, hosted inference gateways, or multi-user team workspaces.
* Video editing, timeline compositing, or temporal AI generation (explicitly deferred to v2+).
* Replacing dedicated node editors for power users who want to author custom graphs from scratch (instead, consume exported workflows/models cleanly).

---

## 3. Target Users & Core Workflows

* **Primary Persona (Power User / Tinkerer):** Comfortable with Photoshop concepts, owns a mid-to-high-end GPU or Apple Silicon Mac, wants local control, and is willing to paste API keys for edge cases.
* **Core Workflows:**
  1. **Composite & Relight:** Cut out a subject, place them in a moody scene, match directional light/shadows, and brush out artifacts on a mask.
  2. **Targeted Retouching:** Adjust HSL/Curves non-destructively, heal blemishes, or add/modify props via inpainting/instruction edit.
  3. **Model Swapping & Fallback:** Assign a local model to background removal, route relighting to a local runner with automatic cloud fallback on out-of-memory (OOM).

---

## 4. Workspace & UI Requirements (Photoshop-Familiar Layout)

1. **Top Menu & Options Bar:** Standard menus (`File`, `Edit`, `Image`, `Layer`, `Select`, `Filter`, `AI`, `View`, `Window`) plus a context-sensitive tool options bar.
2. **Left Toolbar:** Move/Transform, Marquee/Lasso/AI Object Select, Healing/Brush/Clone/Dodge & Burn, Shape/Text/Eyedropper/Crop, color swatches, and Quick Mask.
3. **Center Canvas:** Tabbed documents, pan/zoom, rulers, exact alpha/bounding-box mask round-tripping, and a floating **Contextual Task Bar** (*Remove Background*, *Harmonize*, *Relight*, *Generative Fill*).
4. **Right Dock:**
   * **Properties / Adjustments:** Real-time non-AI controls (HSL, Curves, Levels, Exposure, White Balance, Color Grading).
   * **AI Studio:** Prompt, model selector pill, seed, strength/denoise, and Local/Cloud override.
   * **Layers:** Blend modes, opacity, visibility, lock, layer masks, adjustment layers, and re-runnable AI layer metadata.
5. **Bottom Status Bar:** Zoom, dimensions/color profile, and a clickable **Engine & VRAM Badge** opening the Models & Providers screen.

---

## 5. Models & Providers Screen Requirements

Accessible via `Ctrl+,` / `Cmd+,` or the status bar badge, organized into four tabs:

### Tab 1: Task Routing
* Per-slot assignments for `background_removal`, `relighting`, `inpainting`, `instruction_edit`, `upscale`, and `depth_normals`.
* Independent selection of an installed local model or configured cloud provider per slot.
* Fallback rule toggle (e.g., *Local first -> Cloud on OOM/error*).

### Tab 2: Local Models
* Hardware summary header (GPU vendor, VRAM / unified memory, free disk space).
* Manifest-driven catalog showing format (`ONNX`, `safetensors`, `GGUF`), estimated VRAM, download/update/remove actions, SHA-256 verification, and resumable downloads.
* **Scan Existing Folder** to reuse existing ComfyUI/Hugging Face caches without duplicate downloads.
* Manual **Load / Unload VRAM** actions.

### Tab 3: Cloud Providers (BYOK Vault)
* Provider cards (e.g., `fal.ai`, `Replicate`, `OpenRouter` / `Gemini` / `OpenAI`, `RunPod`, and custom OpenAI-compatible/self-hosted endpoints).
* Masked API key entry, connection test, optional endpoint/model overrides, and enable toggles.
* Keys must be stored in the OS keychain (never plain-text JSON or `localStorage`).

### Tab 4: Privacy & Execution Rules
* **Offline / Local-Only Kill Switch** that hard-blocks outbound AI network requests.
* Optional confirmation dialog before sending cropped regions/masks to third-party APIs.

---

## 6. Technical Architecture & Routing

* **Desktop Shell & Canvas:** Tauri (Rust backend + React/TypeScript frontend) with WebGL/WebGPU shaders for 60fps traditional adjustments and compositing.
* **Unified Engine Router:** Single internal contract—`runTask(slot, { image, mask, prompt, params }) -> { outputImage, metadata }`—abstracting both local runners and BYOK APIs.
* **Local Tiers:**
  * Lightweight ONNX Runtime with execution providers (CUDA/TensorRT, DirectML, CoreML).
  * Heavy swappable diffusion/editing via a managed or user-supplied headless ComfyUI sidecar.
* **Memory & Non-Destructive State:** LRU model unloading to prevent VRAM thrashing; AI layers persist `provider`, `model_id`, `mode` (`local` | `cloud`), `prompt`, `seed`, and `params` for non-destructive re-runs.

---

## 7. Phased Roadmap & Success Criteria

| Phase | Scope | Exit Criteria |
| :--- | :--- | :--- |
| **Phase 1: Core Editor** | Tauri + WebGPU canvas, layers, masks, blend modes, HSL/Curves, brushes | Smooth 60fps edits and `.psd`/project-style non-destructive save/load |
| **Phase 2: Hub & BYOK** | Models & Providers UI, OS keychain vault, 2 local tasks + 1 cloud fallback | Verified downloads, folder scan, working local-to-cloud fallback |
| **Phase 3: Relight & Guardrails** | Headless ComfyUI/relighting pipeline, per-slot routing, privacy lock | Seamless relit composite workflow with zero VRAM crashes |
| **Future (v2+)** | Video timeline, frame-consistent masking, temporal AI | Deferred until image core is stable |

---

## 8. Key Risks & Mitigations

* **VRAM Thrashing / OOM:** Enforce VRAM estimates in the registry, unload idle models via LRU, and fall back cleanly to BYOK cloud when enabled.
* **Mask / Coordinate Drift:** Pass full-canvas dimensions and exact alpha masks—never unaligned screenshots.
* **Model Licensing Drift:** Surface `license` metadata in manifests; keep non-commercial vs. commercial restrictions visible to users.