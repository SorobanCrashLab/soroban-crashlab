#!/usr/bin/env node
/**
 * Lighthouse LCP / INP baseline gate (#2625).
 *
 * Reads the LHRs LHCI collected (`lhr-*.json`) for each form factor, compares
 * the per-route medians with `lighthouse-baselines.json`, prints a markdown
 * report and exits 1 when any budget is exceeded, any baseline regressed, or
 * any expected route/metric was not measured.
 *
 *   node scripts/lighthouse-budgets.mjs                         # check (CI)
 *   node scripts/lighthouse-budgets.mjs --update --reason "…"   # lower baselines
 *   node scripts/lighthouse-budgets.mjs --update --allow-increase --reason "…"
 *
 * Review process: docs/performance/lighthouse-baselines.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  FORM_FACTORS,
  evaluateFormFactor,
  proposeBaselineUpdate,
  renderReport,
  summarizeLhrs,
  validateBaselineFile,
} from './lighthouse-baseline-lib.mjs';

const webDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback = undefined) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const baselinePath = path.resolve(webDir, value('--baselines', 'lighthouse-baselines.json'));
const runDirs = {
  desktop: path.resolve(webDir, value('--desktop-dir', '.lighthouseci-desktop')),
  mobile: path.resolve(webDir, value('--mobile-dir', '.lighthouseci-mobile')),
};

function loadLhrs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('lhr-') && f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

const baselines = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const problems = validateBaselineFile(baselines);
if (problems.length > 0) {
  console.error('lighthouse-baselines.json is invalid:\n' + problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(2);
}

const measured = Object.fromEntries(
  FORM_FACTORS.map((ff) => [ff, summarizeLhrs(loadLhrs(runDirs[ff]))])
);

if (flag('--update')) {
  try {
    const { next, changes } = proposeBaselineUpdate(baselines, measured, {
      reason: value('--reason'),
      allowIncrease: flag('--allow-increase'),
      reviewer: value('--requested-by'),
    });
    if (changes.length === 0) {
      console.log('Baselines already match the measurements; nothing to update.');
    } else {
      fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
      for (const c of changes) {
        console.log(`${c.formFactor} ${c.route} ${c.metric}: ${c.from ?? 'unset'} -> ${c.to} ms`);
      }
      console.log(`Updated ${path.relative(webDir, baselinePath)}. Commit it in a PR for review.`);
    }
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

const evaluations = FORM_FACTORS.map((ff) => ({
  formFactor: ff,
  ...evaluateFormFactor(ff, measured[ff], baselines),
}));
const report = renderReport(evaluations);
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');

const failed = evaluations.flatMap((e) => e.failures);
if (failed.length > 0) {
  for (const f of failed) {
    console.error(`::error::${f.formFactor} ${f.route} ${f.metric}: ${f.reason}`);
  }
  process.exit(1);
}
