#!/usr/bin/env node
import { buildGeneratedFixtures, DETERMINISTIC_FIXTURE_SEEDS } from '../src/lib/reproducers/fixtures.ts';
import { validateGeneratedFixtures } from '../src/lib/reproducers/validation.ts';

const fixtures = buildGeneratedFixtures(DETERMINISTIC_FIXTURE_SEEDS);
const report = validateGeneratedFixtures(fixtures);
const failed = report.results.filter((r) => !r.compiled || !r.passed || !r.deterministic);
for (const r of report.results) {
  const status = r.compiled && r.passed ? 'ok' : 'fail';
  console.log(`${status}\t${r.format}\t${r.fixtureId}${r.error ? `\t${r.error}` : ''}`);
}
if (failed.length > 0) {
  console.error(`Fixture validation failed: ${failed.map((f) => f.fixtureId).join(', ')}`);
  process.exit(1);
}
console.log(`Validated ${report.results.length} fixtures (deterministic=${report.deterministic})`);
