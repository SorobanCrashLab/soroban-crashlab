import { describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { buildGeneratedFixtures, DETERMINISTIC_FIXTURE_SEEDS } from './fixtures';
import { validateGeneratedFixtures } from './validation';

function has(cmd: string): boolean {
  try { execSync(`command -v ${cmd}`, { stdio: 'ignore' }); return true; } catch { return false; }
}

describe('generated reproducers fixtures (HRD-089)', () => {
  it('generates deterministic fixture content for fixed seeds', () => {
    const a = buildGeneratedFixtures(DETERMINISTIC_FIXTURE_SEEDS).map((f) => ({ id: f.id, content: f.content }));
    const b = buildGeneratedFixtures(DETERMINISTIC_FIXTURE_SEEDS).map((f) => ({ id: f.id, content: f.content }));
    expect(a).toEqual(b);
  });

  it('compiles and runs every generated fixture', () => {
    const fixtures = buildGeneratedFixtures(DETERMINISTIC_FIXTURE_SEEDS);
    const requireAll = process.env.FIXTURE_VALIDATE_ALL === '1';
    const canRust = has('rustc');
    const canPy = has('python3');

    if (requireAll) {
      expect(canRust, 'rustc required for fixture validation').toBe(true);
      expect(canPy, 'python3 required for fixture validation').toBe(true);
    }

    const selected = fixtures.filter((f) => {
      if (f.format === 'ts') return true;
      if (f.format === 'rust') return requireAll || canRust;
      if (f.format === 'python') return requireAll || canPy;
      return false;
    });

    // Always cover all formats when toolchains exist; TS is mandatory.
    expect(selected.some((f) => f.format === 'ts')).toBe(true);

    const report = validateGeneratedFixtures(selected);
    const failures = report.results.filter((r) => !r.compiled || !r.passed);
    expect(failures, failures.map((f) => f.error).join('\n')).toEqual([]);
    expect(report.deterministic).toBe(true);
    expect(report.results).toHaveLength(selected.length);

    if (requireAll) {
      expect(selected.length).toBe(fixtures.length);
    }
  }, 120000);
});
