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
    expect(report.results.every((result) => /^[a-f0-9]{64}$/.test(result.executionHash ?? ''))).toBe(
      true,
    );

    if (requireAll) {
      expect(selected.length).toBe(fixtures.length);
    }
  }, 120000);

  it('names compile and runtime failures and preserves the completed stage', () => {
    const fixture = buildGeneratedFixtures(DETERMINISTIC_FIXTURE_SEEDS)[0];
    const compileFailure = validateGeneratedFixtures([
      { ...fixture, content: 'describe( => {' },
    ]).results[0];
    expect(compileFailure.compiled).toBe(false);
    expect(compileFailure.passed).toBe(false);
    expect(compileFailure.error).toContain(fixture.id);

    const runtimeFailure = validateGeneratedFixtures([
      {
        ...fixture,
        content: fixture.content.replace(
          '    expect(result).toEqual(',
          "    throw new Error('fixture runtime failure');\n    expect(result).toEqual(",
        ),
      },
    ]).results[0];
    expect(runtimeFailure.compiled).toBe(true);
    expect(runtimeFailure.passed).toBe(false);
    expect(runtimeFailure.error).toContain(fixture.id);
  });
});
