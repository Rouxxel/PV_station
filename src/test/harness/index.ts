// Dev/test-only loader for harness.html: every sibling module is exposed on
// window.__harness[<file name without .ts>] so Playwright specs can call it from page.evaluate.
// Adding a harness module adds a file; this loader never changes.

export type HarnessRegistry = Record<string, Record<string, unknown>>;

declare global {
  interface Window {
    __harness?: HarnessRegistry;
  }
}

const modules = import.meta.glob<Record<string, unknown>>(['./*.ts', '!./index.ts'], {
  eager: true,
});

const registry: HarnessRegistry = {};
for (const [path, module] of Object.entries(modules)) {
  const name = path.replace(/^\.\//, '').replace(/\.ts$/, '');
  registry[name] = module;
}

window.__harness = registry;
document.getElementById('harness-root')?.setAttribute('data-ready', 'true');
