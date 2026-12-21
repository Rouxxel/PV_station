# Tech Stack & Verification Commands

> Versions below are the planned majors. Exact versions get pinned by the dependency spike and the scaffold issue (lockfiles committed). Prefer releases published at least 7 days before install; never use `latest`, `*` or open-ended ranges.

## 1. Stack & Key Dependencies
- **Language / Runtime:** TypeScript (frontend, strict mode) on Node 26 (local: 26.15.0) / npm 11; Rust stable (local: 1.97.1, target `x86_64-pc-windows-msvc`).
- **Desktop shell:** Tauri **2.x stable** (`tauri`, `tauri-build`, `@tauri-apps/cli`, `@tauri-apps/api`) + `tauri-plugin-dialog` 2.x. Do **not** use Tauri 3 alphas.
- **Frontend:** React 19, Vite 8 (`@vitejs/plugin-react`), zustand 5 (state), `fflate` (ZIP for `.pvs`). Plain CSS with design tokens from `documentation/design/AESTHETICS.md` §11 in `src/app/theme.css`; no UI kit in Phase 1. Fonts bundled offline from npm: `@fontsource-variable/space-grotesk`, `@fontsource-variable/jetbrains-mono`, `@fontsource/doto` (all SIL OFL 1.1).
- **Rendering:** WebGL2 / GLSL ES 3.00, written directly (no rendering library). Targets WebView2 (Chromium) on Windows; the same code must run in WebKit-based webviews later.
- **Testing:** Vitest 5 (unit tests for `src/core`, Node environment), Playwright 1.x with Chromium (GPU-vs-CPU reference tests, UI workflow tests, benchmark), `cargo test` for Rust.
- **Lint / format:** ESLint 10 + typescript-eslint, Prettier 3, `cargo fmt`, `cargo clippy`.
- **TypeScript compiler:** TypeScript 6.0.3 (TS 7 was newer than the 7-day cutoff at spike time; revisit together with typescript-eslint support).
- **Database / Infra:** none. No network access at runtime. CI on GitHub Actions (`windows-latest`).
- **Prerequisites (Windows):** Visual Studio 2022 Build Tools with the "Desktop development with C++" workload + Windows 10/11 SDK (required by Rust MSVC linking and Tauri), WebView2 runtime (ships with Windows 11).

### Pinned versions (dependency spike, 2026-12-18)
Resolved with a 7-day publish cutoff (`npm install --before=2026-12-11`, crates.io dates checked). Install with `--save-exact`; Cargo uses `=` pins. Upgrades happen deliberately in their own change.

| Package | Version | Package | Version |
| --- | --- | --- | --- |
| `react`, `react-dom` | 19.3.1 | `@types/react` / `@types/react-dom` | 19.3.3 / 19.3.0 |
| `zustand` | 5.1.0 | `fflate` | 0.8.4 |
| `@tauri-apps/api` | 2.13.0 | `@tauri-apps/cli` | 2.13.0 |
| `@tauri-apps/plugin-dialog` | 2.9.0 | `vite` | 8.4.2 |
| `@vitejs/plugin-react` | 6.3.1 | `typescript` | 6.0.3 |
| `vitest` | 5.1.2 | `@playwright/test` | 1.66.0 |
| `eslint` / `@eslint/js` | 10.16.0 / 10.0.1 | `typescript-eslint` | 8.75.0 |
| `eslint-plugin-react-hooks` | 7.1.1 | `globals` | 17.15.0 |
| `prettier` | 3.10.2 | `@fontsource-variable/space-grotesk` | 5.3.1 |
| `@fontsource-variable/jetbrains-mono` | 5.3.1 | `@fontsource/doto` | 5.3.1 |
| crate `tauri` | 2.13.0 (MSRV 1.92) | crate `tauri-build` | 2.8.0 |
| crate `tauri-plugin-dialog` | 2.9.0 (MSRV 1.94) | crates `serde` / `serde_json` | 1.0.230 / 1.0.157 |

Spike results: `tsc --noEmit`, `vite build`, `vitest run`, `eslint --max-warnings 0` all pass together on Node 26 / npm 11; React + zustand + fflate + the three font packages bundle cleanly; Playwright headless Chromium (Windows) exposes **WebGL2 and `EXT_color_buffer_float`**, so GPU-vs-CPU tests and `RGBA16F` render targets work in CI without a GPU. Rust/Tauri compilation is **not yet verified locally**: it requires the Visual Studio C++ Build Tools (see Prerequisites); the first desktop-shell issue verifies it, and CI (`windows-latest` has MSVC) verifies it on every PR.

## 2. Canonical CLI Commands
All commands run from the repository root. In Git Bash on Windows the bare `npm` shim can fail; use `npm.cmd` / `npx.cmd` there. In CI and PowerShell plain `npm` works. Commands are created with the project scaffold; until then they are `[VERIFY AFTER SCAFFOLD]`.

- **Install:** `npm ci`
- **Dev (browser only):** `npm run dev` (Vite on port 1420)
- **Dev (desktop app):** `npm run tauri dev`
- **Build / Typecheck:** `npm run typecheck` (`tsc --noEmit`) && `npm run build` (Vite production build) && `cargo check --manifest-path src-tauri/Cargo.toml --locked`
- **Desktop installer:** `npm run tauri build` (NSIS/MSI under `src-tauri/target/release/bundle/`)
- **Windows executables:** `npm run build:executables` builds x64 + arm64 NSIS installers into the ignored `executables/windows/` folder (script `scripts/build-executables.mjs`; needs VS 2022 Build Tools with the C++ workload — plus the ARM64/ARM64EC build-tools component for arm64).
- **Lint / Format:** `npm run lint` (ESLint, zero warnings) && `npm run format:check` (Prettier) && `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` && `cargo clippy --manifest-path src-tauri/Cargo.toml --locked -- -D warnings`
- **Test (Single File/Slice):** `npx vitest run <path/to/file.test.ts>` · `npx playwright test <e2e/file.spec.ts>` · `cargo test --manifest-path src-tauri/Cargo.toml <test_name>`
- **Test (Full Suite):** `npm test` (Vitest, all unit tests) && `npm run e2e` (Playwright Chromium; WebGL2 via SwiftShader in headless CI) && `cargo test --manifest-path src-tauri/Cargo.toml --locked`
- **Benchmark (local only, needs the real GPU):** `npm run bench` (Playwright headed Chromium; prints p95 frame times and fails above 16.7 ms). Not part of CI; run on the reference machine at milestone closeout.
