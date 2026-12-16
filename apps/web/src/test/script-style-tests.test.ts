import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { findScriptStyleTests, QUARANTINED_TESTS } from './script-style-tests';

/**
 * Runs every script-style test through Vitest. Importing the module executes
 * its top-level assertions, so a failure surfaces as a failing `it()` — the
 * same signal `node <file>.js` exiting non-zero used to give. See
 * `script-style-tests.ts` for why these files are not rewritten as suites.
 */
const WEB_ROOT = path.resolve(__dirname, '../..');
const scriptStyleTests = findScriptStyleTests(WEB_ROOT);

describe('script-style tests', () => {
  it('discovers the script-style suites on disk', () => {
    // Guards against a refactor that silently stops matching any file and
    // leaves the whole legacy corpus unrun while CI still reports green.
    expect(scriptStyleTests.length).toBeGreaterThan(50);
  });

  it('does not list a quarantined file as runnable', () => {
    expect(scriptStyleTests.filter((f) => QUARANTINED_TESTS.includes(f))).toEqual([]);
  });

  // Legacy script-style suites sometimes declare describe/it/hooks even
  // though they are pure assertion scripts. Inside this wrapper those calls
  // must execute immediately; real registration is not allowed here.
  for (const relativePath of scriptStyleTests) {
    it(relativePath, async () => {
      const globals = globalThis as unknown as Record<string, unknown>;
      const saved = {
        describe: globals.describe,
        it: globals.it,
        test: globals.test,
        beforeEach: globals.beforeEach,
        afterEach: globals.afterEach,
        beforeAll: globals.beforeAll,
        afterAll: globals.afterAll,
      };
      const runNow = (_name: unknown, fn?: () => unknown) => fn?.();
      globals.describe = runNow;
      globals.it = runNow;
      globals.test = runNow;
      globals.beforeEach = () => {};
      globals.afterEach = () => {};
      globals.beforeAll = () => {};
      globals.afterAll = () => {};
      try {
        await import(/* @vite-ignore */ path.join(WEB_ROOT, relativePath));
      } finally {
        Object.assign(globals, saved);
      }
    });
  }
});
