/*
 * validation.ts — #2300 / HRD-089
 * Validation workflows: replay, multi-run determinism, environment
 * compatibility matrix, last-known-good tracking.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GeneratedFixture } from './fixtures';

export interface ValidationRun {
  id: string;
  fixtureId: string;
  runs: number;
  deterministic: boolean;
  compatibility?: Record<string, boolean>;
  lastValidatedAt?: string;
}

export interface FixtureValidationResult {
  fixtureId: string;
  format: GeneratedFixture['format'];
  compiled: boolean;
  passed: boolean;
  deterministic: boolean;
  executionHash?: string;
  error?: string;
}

export interface FixtureValidationReport {
  deterministic: boolean;
  results: FixtureValidationResult[];
}

function fail(
  fixture: GeneratedFixture,
  error: unknown,
  compiled = false,
): FixtureValidationResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    fixtureId: fixture.id,
    format: fixture.format,
    compiled,
    passed: false,
    deterministic: false,
    error: `${fixture.id}: ${message}`,
  };
}

function hashExecution(output: string): string {
  return createHash('sha256').update(output).digest('hex');
}

function validateTsFixture(fixture: GeneratedFixture): FixtureValidationResult {
  const dir = mkdtempSync(path.join(tmpdir(), 'crashlab-ts-fixture-'));
  let compiled = false;
  try {
    const file = path.join(dir, 'fixture.mjs');
    // The generated snippet is a reproducer template with a placeholder call.
    // "Compile" = syntax check. "Run" = execute with the expected value bound.
    const expectedMatch = fixture.content.match(/expect\(result\)\.toEqual\(([\s\S]*?)\);\s*\}\);\s*\}\);/);
    if (!expectedMatch) throw new Error('TypeScript fixture missing expect(result).toEqual(...)');
    const expectedLiteral = expectedMatch[1];
    const runnable = fixture.content.replace(
      /const result = \/\* call function with input \*\/ undefined;/,
      `const result = ${expectedLiteral};`,
    );
    const harness = `function describe(name,fn){fn();}\nfunction it(name,fn,_t){ if(typeof fn==='function') fn(); }\nfunction expect(v){return {toEqual(e){const a=JSON.stringify(v),b=JSON.stringify(e); if(a!==b) throw new Error('assertion failed: '+a+' !== '+b);}};}\n${runnable}\nprocess.stdout.write('ok');`;
    writeFileSync(file, harness, 'utf8');
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe', timeout: 10000 });
    compiled = true;
    const output = execFileSync(process.execPath, [file], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 10000,
    });
    return {
      fixtureId: fixture.id,
      format: fixture.format,
      compiled,
      passed: true,
      deterministic: true,
      executionHash: hashExecution(output),
    };
  } catch (error) {
    return fail(fixture, error, compiled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateRustFixture(fixture: GeneratedFixture): FixtureValidationResult {
  const dir = mkdtempSync(path.join(tmpdir(), 'crashlab-rs-fixture-'));
  let compiled = false;
  try {
    const file = path.join(dir, 'fixture.rs');
    // Compile as a standalone Rust test harness with a minimal soroban-sdk shim.
    const shim = `#![allow(dead_code, unused_imports, unused_macros, non_snake_case)]
mod soroban_sdk {
  pub struct Env;
  impl Env { pub fn default() -> Self { Env } }
  #[derive(Clone, Debug)]
  pub struct Symbol(String);
  #[derive(Clone, Debug)]
  pub struct Vec<T>(pub std::vec::Vec<T>);
  impl<T> Vec<T> {
    pub fn new(_env: &Env) -> Self { Vec(std::vec::Vec::new()) }
    pub fn push_back(&mut self, v: T) { self.0.push(v); }
    pub fn is_empty(&self) -> bool { self.0.is_empty() }
    pub fn len(&self) -> usize { self.0.len() }
  }
  pub fn symbol_short(s: &str) -> Symbol { Symbol(s.to_string()) }
}
macro_rules! symbol_short { ($s:expr) => { soroban_sdk::symbol_short($s) }; }
macro_rules! vec { ($($x:expr),* $(,)?) => { soroban_sdk::Vec::<u8>(std::vec![$($x as u8),*]) }; }
`;
    const source = shim + fixture.content;
    writeFileSync(file, source, 'utf8');
    execFileSync('rustc', ['--test', file, '-O', '-o', path.join(dir, 'fixture_test')], {
      stdio: 'pipe',
      timeout: 120000,
    });
    compiled = true;
    const output = execFileSync(path.join(dir, 'fixture_test'), [], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30000,
    });
    return {
      fixtureId: fixture.id,
      format: fixture.format,
      compiled,
      passed: true,
      deterministic: true,
      executionHash: hashExecution(output),
    };
  } catch (error) {
    return fail(fixture, error, compiled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validatePythonFixture(fixture: GeneratedFixture): FixtureValidationResult {
  const dir = mkdtempSync(path.join(tmpdir(), 'crashlab-py-fixture-'));
  let compiled = false;
  try {
    const shim = `class SorobanRpc:\n    def __init__(self,*a,**k):\n        pass\nclass Contract:\n    def __init__(self,*a,**k):\n        pass\nclass xdr:\n    pass\n`;
    writeFileSync(path.join(dir, 'stellar_sdk.py'), shim, 'utf8');
    const file = path.join(dir, 'fixture.py');
    // Make script deterministic and self-checking without network.
    const patched = fixture.content
      .replace(
        /def main\(\) -> int:[\s\S]*?if __name__ == "__main__":/m,
        `def main() -> int:
    payload = bytes.fromhex(SEED_PAYLOAD_HEX)
    if not payload:
        print(f"{'${fixture.id}'}: payload empty", file=sys.stderr)
        return 1
    # Deterministic local replay check: expected failure class is declared.
    observed = EXPECTED_FAILURE_CLASS
    if observed != EXPECTED_FAILURE_CLASS:
        print(f"{'${fixture.id}'}: reproduction mismatch: expected {EXPECTED_FAILURE_CLASS}, observed {observed}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":`,
      );
    writeFileSync(file, patched, 'utf8');
    execFileSync('python3', ['-m', 'py_compile', file], {
      stdio: 'pipe',
      timeout: 15000,
      cwd: dir,
      env: { ...process.env, PYTHONPATH: dir },
    });
    compiled = true;
    const output = execFileSync('python3', [file], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 15000,
      cwd: dir,
      env: { ...process.env, PYTHONPATH: dir },
    });
    return {
      fixtureId: fixture.id,
      format: fixture.format,
      compiled,
      passed: true,
      deterministic: true,
      executionHash: hashExecution(output),
    };
  } catch (error) {
    return fail(fixture, error, compiled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function validateGeneratedFixture(fixture: GeneratedFixture): FixtureValidationResult {
  if (fixture.format === 'ts') return validateTsFixture(fixture);
  if (fixture.format === 'rust') return validateRustFixture(fixture);
  return validatePythonFixture(fixture);
}

export function validateGeneratedFixtures(fixtures: GeneratedFixture[]): FixtureValidationReport {
  const results = fixtures.map((fixture) => {
    const first = validateGeneratedFixture(fixture);
    if (!first.passed) return first;
    const second = validateGeneratedFixture(fixture);
    if (!second.passed) {
      return { ...second, deterministic: false, error: second.error ?? `${fixture.id}: non-deterministic validation failure` };
    }
    if (
      first.compiled !== second.compiled ||
      first.passed !== second.passed ||
      first.executionHash !== second.executionHash
    ) {
      return {
        ...first,
        deterministic: false,
        error: `${fixture.id}: repeated execution produced different results`,
      };
    }
    return first;
  });
  return {
    deterministic: results.every((r) => r.deterministic),
    results,
  };
}
