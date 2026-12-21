#!/usr/bin/env node
/**
 * Builds the Windows desktop installers (x64 + arm64) and copies them into
 * `executables/windows/` at the repository root.
 *
 *   node scripts/build-executables.mjs            (or: npm run build:executables)
 *
 * Prerequisites (checked up front, with exact guidance when missing):
 *   - Rust toolchain (rustup, cargo) — https://rustup.rs
 *   - Visual Studio 2022 Build Tools, "Desktop development with C++" workload
 *     (carries the x64 MSVC compiler/linker)
 *   - additionally, for the arm64 installer: the individual component
 *     "MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools (Latest)"
 *     (Visual Studio Installer → Modify → Individual components)
 *
 * Each architecture is built with `npm run tauri build -- --target <triple>`.
 * The arm64 build is a cross-compile: it runs on an x64 machine but requires
 * the ARM64 MSVC libraries above plus the Rust target standard library, which
 * this script installs with `rustup target add` (idempotent).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'executables', 'windows');

const TARGETS = [
  { arch: 'x64', triple: 'x86_64-pc-windows-msvc', msvcComponent: 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' },
  { arch: 'arm64', triple: 'aarch64-pc-windows-msvc', msvcComponent: 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' },
];

function fail(message) {
  console.error(`\nerror: ${message}`);
  process.exit(1);
}

function haveCommand(command, args = ['--version']) {
  const result = spawnSync(command, args, { stdio: 'ignore', shell: true });
  return result.status === 0;
}

/** Runs vswhere -requires <component> and reports whether any installation provides it. */
function haveMsvcComponent(vswhere, component) {
  if (!existsSync(vswhere)) return false;
  try {
    const out = execFileSync(vswhere, [
      '-products', '*',
      '-requires', component,
      '-property', 'installationPath',
    ], { encoding: 'utf8' }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', shell: true, cwd: ROOT });
  return result.status === 0;
}

const version = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
console.log(`PV Station ${version} — building Windows executables into executables/windows/`);

// ---- prerequisites --------------------------------------------------------
if (!haveCommand('cargo')) {
  fail('cargo not found. Install the Rust toolchain from https://rustup.rs and re-run.');
}
const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');

const buildable = [];
const skipped = [];
for (const target of TARGETS) {
  if (!haveMsvcComponent(vswhere, target.msvcComponent)) {
    skipped.push(target);
    continue;
  }
  buildable.push(target);
}
if (skipped.length === TARGETS.length) {
  fail(
    'no MSVC C++ toolchain found. Install Visual Studio 2022 Build Tools with the ' +
    '"Desktop development with C++" workload (https://visualstudio.microsoft.com/visual-studio-build-tools/), ' +
    'plus the individual component "MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools (Latest)" for arm64, then re-run.',
  );
}
for (const target of skipped) {
  console.warn(
    `warning: skipping ${target.arch} — MSVC component ${target.msvcComponent} not installed ` +
    '(Visual Studio Installer → Modify → Individual components).',
  );
}

// ---- builds ---------------------------------------------------------------
mkdirSync(OUT_DIR, { recursive: true });
const results = [];
for (const target of buildable) {
  console.log(`\n== ${target.arch} (${target.triple}) ==`);
  if (!run('rustup', ['target', 'add', target.triple])) {
    results.push({ ...target, ok: false, note: 'rustup target add failed' });
    continue;
  }
  const ok = run('npm', ['run', 'tauri', 'build', '--', '--target', target.triple, '--bundles', 'nsis']);
  if (!ok) {
    results.push({ ...target, ok: false, note: 'tauri build failed' });
    continue;
  }
  const bundleDir = join(ROOT, 'src-tauri', 'target', target.triple, 'release', 'bundle', 'nsis');
  const installer = existsSync(bundleDir)
    ? readdirSync(bundleDir).find((name) => name.endsWith('-setup.exe'))
    : undefined;
  if (!installer) {
    results.push({ ...target, ok: false, note: `no *-setup.exe found in ${bundleDir}` });
    continue;
  }
  const destination = join(OUT_DIR, `pv-station-${version}-windows-${target.arch}-setup.exe`);
  copyFileSync(join(bundleDir, installer), destination);
  results.push({ ...target, ok: true, note: destination });
}

// ---- summary --------------------------------------------------------------
console.log('\n== summary ==');
let failures = 0;
for (const result of results) {
  if (result.ok) {
    console.log(`  ${result.arch}: ${result.note}`);
  } else {
    failures += 1;
    console.error(`  ${result.arch}: FAILED — ${result.note}`);
  }
}
for (const target of skipped) failures += 1;
if (failures > 0) process.exit(1);
console.log('\nall installers built.');
