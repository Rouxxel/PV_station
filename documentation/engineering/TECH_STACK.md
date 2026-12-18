# Tech Stack & Verification Commands

> Versions below are the planned majors. Exact versions get pinned by the dependency spike and the scaffold issue (lockfiles committed). Prefer releases published at least 7 days before install; never use `latest`, `*` or open-ended ranges.

## 1. Stack & Key Dependencies
- **Language / Runtime:** TypeScript (frontend, strict mode) on Node 26 (local: 26.15.0) / npm 11; Rust stable (local: 1.97.1, target `x86_64-pc-windows-msvc`).
- **Desktop shell:** Tauri **2.x stable** (`tauri`, `tauri-build`, `@tauri-apps/cli`, `@tauri-apps/api`) + `tauri-plugin-dialog` 2.x. Do **not** use Tauri 3 alphas.
- **Frontend:** React 19, Vite 8 (`@vitejs/plugin-react`), zustand 5 (state), `fflate` (ZIP for `.pvs`). Plain CSS with design tokens from `documentation/design/AESTHETICS.md` §11 in `src/app/theme.css`; no UI kit in Phase 1. Fonts bundled offline from npm: `@fontsource-variable/space-grotesk`, `@fontsource-variable/jetbrains-mono`, `@fontsource/doto` (all SIL OFL 1.1).
- **Rendering:** WebGL2 / GLSL ES 3.00, written directly (no rendering library). Targets WebView2 (Chromium) on Windows; the same code must run in WebKit-based webviews later.
- **Testing:** Vitest 5 (unit tests for `src/core`, Node environment), Playwright 1.x with Chromium (GPU-vs-CPU reference tests, UI workflow tests, benchmark), `cargo test` for Rust.
- **Lint / format:** ESLint 10 + typescript-eslint, Prettier 3, `cargo fmt`, `cargo clippy`.
- **TypeScript compiler:** TS 7 is current on npm; the spike confirms typescript-eslint and Vite compatibility, otherwise pin the newest compatible 5.x/6.x and record why here.
- **Database / Infra:** none. No network access at runtime. CI on GitHub Actions (`windows-latest`).
- **Prerequisites (Windows):** Visual Studio 2022 Build Tools with the "Desktop development with C++" workload + Windows 10/11 SDK (required by Rust MSVC linking and Tauri), WebView2 runtime (ships with Windows 11).

## 2. Canonical CLI Commands
All commands run from the repository root. In Git Bash on Windows the bare `npm` shim can fail; use `npm.cmd` / `npx.cmd` there. In CI and PowerShell plain `npm` works. Commands are created with the project scaffold; until then they are `[VERIFY AFTER SCAFFOLD]`.

- **Install:** `npm ci`
- **Dev (browser only):** `npm run dev` (Vite on port 1420)
- **Dev (desktop app):** `npm run tauri dev`
- **Build / Typecheck:** `npm run typecheck` (`tsc --noEmit`) && `npm run build` (Vite production build) && `cargo check --manifest-path src-tauri/Cargo.toml --locked`
- **Desktop installer:** `npm run tauri build` (NSIS/MSI under `src-tauri/target/release/bundle/`)
- **Lint / Format:** `npm run lint` (ESLint, zero warnings) && `npm run format:check` (Prettier) && `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` && `cargo clippy --manifest-path src-tauri/Cargo.toml --locked -- -D warnings`
- **Test (Single File/Slice):** `npx vitest run <path/to/file.test.ts>` · `npx playwright test <e2e/file.spec.ts>` · `cargo test --manifest-path src-tauri/Cargo.toml <test_name>`
- **Test (Full Suite):** `npm test` (Vitest, all unit tests) && `npm run e2e` (Playwright Chromium; WebGL2 via SwiftShader in headless CI) && `cargo test --manifest-path src-tauri/Cargo.toml --locked`
- **Benchmark (local only, needs the real GPU):** `npm run bench` (Playwright headed Chromium; prints p95 frame times and fails above 16.7 ms). Not part of CI; run on the reference machine at milestone closeout.
