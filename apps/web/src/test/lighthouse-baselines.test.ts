import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateFormFactor,
  proposeBaselineUpdate,
  renderReport,
  routeOf,
  summarizeLhrs,
  validateBaselineFile,
} from '../../scripts/lighthouse-baseline-lib.mjs';

const WEB_DIR = path.resolve(__dirname, '../..');
const BASELINE_PATH = path.join(WEB_DIR, 'lighthouse-baselines.json');
const baselines = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));

type Metrics = { lcp?: number; tbt?: number; inp?: number };

/** Minimal synthetic LHR: only the fields the gate reads. */
function lhr(route: string, m: Metrics) {
  // `/replay/[id]` stands for a concrete job page.
  route = route === '/replay/[id]' ? '/replay/replay-run-1024-ab12cd34' : route;
  const audits: Record<string, { numericValue: number }> = {};
  if (m.lcp !== undefined) audits['largest-contentful-paint'] = { numericValue: m.lcp };
  if (m.tbt !== undefined) audits['total-blocking-time'] = { numericValue: m.tbt };
  if (m.inp !== undefined) audits['interaction-to-next-paint'] = { numericValue: m.inp };
  return { requestedUrl: `http://127.0.0.1:3210${route}`, finalDisplayedUrl: `http://127.0.0.1:3210${route}`, audits };
}

/** Measurements exactly at each committed baseline (budget-only for unset ones). */
function measurementsAtBaseline(formFactor: 'desktop' | 'mobile', overrides: Record<string, Metrics> = {}) {
  const lhrs = Object.entries(baselines.formFactors[formFactor] as Record<string, any>).map(
    ([route, entry]) =>
      lhr(route, {
        lcp: entry.lcp.baselineMs ?? entry.lcp.budgetMs / 2,
        tbt: entry.inp.baselineMs ?? 100,
        ...overrides[route],
      })
  );
  return summarizeLhrs(lhrs);
}

describe('committed lighthouse-baselines.json', () => {
  it('is valid and reviewable', () => {
    expect(validateBaselineFile(baselines)).toEqual([]);
  });

  it('covers dashboard, runs and replay for both form factors', () => {
    for (const ff of ['desktop', 'mobile']) {
      expect(Object.keys(baselines.formFactors[ff]).sort()).toEqual(['/', '/replay/[id]', '/runs']);
    }
  });

  it('is enforced by the lighthouse workflow and the CI route lists', () => {
    const workflow = fs.readFileSync(path.join(WEB_DIR, '../../.github/workflows/lighthouse.yml'), 'utf8');
    expect(workflow).toContain('scripts/lighthouse-budgets.mjs');
    for (const config of ['lighthouserc.js', 'lighthouserc.mobile.js']) {
      expect(fs.readFileSync(path.join(WEB_DIR, config), 'utf8')).toContain('/replay/[^/]+$');
      expect(fs.readFileSync(path.join(WEB_DIR, config), 'utf8')).toContain('LH_REPLAY_URL');
    }
  });
});

describe('evaluateFormFactor', () => {
  it('passes when every route is at its baseline (budgets met)', () => {
    for (const ff of ['desktop', 'mobile'] as const) {
      const { failures, results } = evaluateFormFactor(ff, measurementsAtBaseline(ff), baselines);
      expect(failures).toEqual([]);
      expect(results.length).toBe(6);
    }
  });

  it('tolerates noise inside the regression tolerance', () => {
    const pct = baselines.tolerances.lcp.regressionPct;
    const base = baselines.formFactors.desktop['/'].lcp.baselineMs;
    const m = measurementsAtBaseline('desktop', { '/': { lcp: Math.floor(base * (1 + pct / 100)) } });
    expect(evaluateFormFactor('desktop', m, baselines).failures).toEqual([]);
  });

  it('fails a regression beyond tolerance even while under budget', () => {
    const budget = baselines.formFactors.desktop['/runs'].lcp.budgetMs;
    const base = baselines.formFactors.desktop['/runs'].lcp.baselineMs;
    const regressed = Math.round(base * 1.15);
    expect(regressed).toBeLessThan(budget + 1); // not a budget failure
    const m = measurementsAtBaseline('desktop', { '/runs': { lcp: regressed } });
    const { failures } = evaluateFormFactor('desktop', m, baselines);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ route: '/runs', metric: 'lcp', status: 'regression' });
  });

  it('fails a budget breach', () => {
    const m = measurementsAtBaseline('mobile', { '/': { lcp: 20000 } });
    const { failures } = evaluateFormFactor('mobile', m, baselines);
    expect(failures[0]).toMatchObject({ route: '/', metric: 'lcp', status: 'over-budget' });
  });

  it('fails the INP budget using the TBT proxy and labels it', () => {
    const m = measurementsAtBaseline('desktop', { '/runs': { tbt: 900 } });
    const { failures, results } = evaluateFormFactor('desktop', m, baselines);
    expect(failures[0]).toMatchObject({ route: '/runs', metric: 'inp', status: 'over-budget' });
    expect(renderReport([{ formFactor: 'desktop', results, failures }])).toContain('INP (TBT proxy)');
  });

  it('prefers real INP over the TBT proxy when the LHR has it', () => {
    const m = summarizeLhrs([lhr('/', { lcp: 1000, tbt: 9999, inp: 120 })]);
    expect(m['/'].inp).toMatchObject({ value: 120, source: 'interaction-to-next-paint' });
  });

  it('fails a route that was not measured instead of skipping it', () => {
    const m = measurementsAtBaseline('desktop');
    delete (m as Record<string, unknown>)['/replay/[id]'];
    const { failures } = evaluateFormFactor('desktop', m, baselines);
    expect(failures.map((f: any) => f.status)).toEqual(['missing', 'missing']);
    expect(failures.every((f: any) => f.route === '/replay/[id]')).toBe(true);
  });

  it('uses the median of the runs, not the worst sample', () => {
    const base = baselines.formFactors.desktop['/'].lcp.baselineMs;
    const m = summarizeLhrs([
      lhr('/', { lcp: base, tbt: 50 }),
      lhr('/', { lcp: base, tbt: 50 }),
      lhr('/', { lcp: base * 3, tbt: 50 }),
    ]);
    expect(m['/'].lcp.value).toBe(base);
    expect(routeOf('http://x/runs/')).toBe('/runs');
  });
});

describe('validateBaselineFile', () => {
  const clone = () => structuredClone(baselines);

  it('rejects a baseline above its budget', () => {
    const f = clone();
    f.formFactors.desktop['/'].lcp.baselineMs = f.formFactors.desktop['/'].lcp.budgetMs + 1;
    expect(validateBaselineFile(f).join('\n')).toContain('exceeds budget');
  });

  it('requires a reviewed history entry', () => {
    const f = clone();
    f.history = [];
    expect(validateBaselineFile(f).join('\n')).toContain('history');
    f.history = [{ date: '2026-01-01', reason: ' ' }];
    expect(validateBaselineFile(f).join('\n')).toContain('reason is required');
  });

  it('requires a budget for every route and metric', () => {
    const f = clone();
    delete f.formFactors.mobile['/runs'].inp;
    expect(validateBaselineFile(f).join('\n')).toContain('mobile["/runs"].inp.budgetMs');
  });
});

describe('proposeBaselineUpdate (review process)', () => {
  const faster = () => ({
    desktop: summarizeLhrs([lhr('/', { lcp: 4000, tbt: 80 })]),
    mobile: {},
  });

  it('records an improvement with its reason in history', () => {
    const { next, changes } = proposeBaselineUpdate(baselines, faster(), {
      reason: 'lazy-loaded the charts',
      date: '2027-01-02',
    });
    expect(changes).toContainEqual({ formFactor: 'desktop', route: '/', metric: 'lcp', from: 5000, to: 4000 });
    expect(next.formFactors.desktop['/'].lcp.baselineMs).toBe(4000);
    expect(next.history.at(-1)).toMatchObject({ date: '2027-01-02', reason: 'lazy-loaded the charts' });
    expect(next.history).toHaveLength(baselines.history.length + 1);
    expect(validateBaselineFile(next)).toEqual([]);
    // Budgets are policy: never touched by an update.
    expect(next.formFactors.desktop['/'].lcp.budgetMs).toBe(baselines.formFactors.desktop['/'].lcp.budgetMs);
  });

  it('refuses to raise a baseline without --allow-increase', () => {
    const slower = { desktop: summarizeLhrs([lhr('/', { lcp: 5500 })]), mobile: {} };
    expect(() => proposeBaselineUpdate(baselines, slower, { reason: 'x' })).toThrow(/--allow-increase/);
    const { next } = proposeBaselineUpdate(baselines, slower, { reason: 'new map widget', allowIncrease: true });
    expect(next.formFactors.desktop['/'].lcp.baselineMs).toBe(5500);
  });

  it('never accepts a baseline over budget, even when increases are allowed', () => {
    const broken = { desktop: summarizeLhrs([lhr('/', { lcp: 99999 })]), mobile: {} };
    expect(() =>
      proposeBaselineUpdate(baselines, broken, { reason: 'x', allowIncrease: true })
    ).toThrow(/over the 6000ms budget/);
  });

  it('requires a reason', () => {
    expect(() => proposeBaselineUpdate(baselines, faster(), { reason: '  ' })).toThrow(/reason/);
  });
});

describe('lighthouse-budgets.mjs (real CLI over LHR files)', () => {
  function stage(overrides: Record<string, Record<string, Metrics>> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-budgets-'));
    for (const ff of ['desktop', 'mobile'] as const) {
      const out = path.join(dir, ff);
      fs.mkdirSync(out);
      const routes = Object.entries(baselines.formFactors[ff] as Record<string, any>);
      let n = 0;
      for (const [route, entry] of routes) {
        for (let run = 0; run < 3; run++) {
          const m = { lcp: entry.lcp.baselineMs ?? entry.lcp.budgetMs / 2, tbt: 100, ...overrides[ff]?.[route] };
          fs.writeFileSync(path.join(out, `lhr-${n++}.json`), JSON.stringify(lhr(route, m)));
        }
      }
    }
    return dir;
  }
  const run = (dir: string, extra: string[] = []) =>
    spawnSync(
      'node',
      [
        path.join(WEB_DIR, 'scripts/lighthouse-budgets.mjs'),
        '--desktop-dir', path.join(dir, 'desktop'),
        '--mobile-dir', path.join(dir, 'mobile'),
        ...extra,
      ],
      { encoding: 'utf8', cwd: WEB_DIR, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } }
    );

  it('exits 0 when budgets and baselines hold', () => {
    const r = run(stage());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Every budget and baseline holds');
  });

  it('exits 1 and names the regressed route when LCP regresses', () => {
    const r = run(stage({ desktop: { '/runs': { lcp: 14500 } } }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('desktop /runs lcp');
  });

  it('exits 1 when a form factor produced no reports at all', () => {
    const dir = stage();
    fs.rmSync(path.join(dir, 'mobile'), { recursive: true });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no measurement');
  });

  it('--update without a reason fails and leaves the baselines untouched', () => {
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-copy-')), 'b.json');
    fs.copyFileSync(BASELINE_PATH, copy);
    const r = run(stage({ desktop: { '/': { lcp: 4000 } } }), ['--baselines', copy, '--update']);
    expect(r.status).toBe(1);
    expect(fs.readFileSync(copy, 'utf8')).toBe(fs.readFileSync(BASELINE_PATH, 'utf8'));
  });

  it('--update with a reason writes a reviewable diff', () => {
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-copy-')), 'b.json');
    fs.copyFileSync(BASELINE_PATH, copy);
    const r = run(stage({ desktop: { '/': { lcp: 4000 } } }), ['--baselines', copy, '--update', '--reason', 'faster hero']);
    expect(r.status).toBe(0);
    const updated = JSON.parse(fs.readFileSync(copy, 'utf8'));
    expect(updated.formFactors.desktop['/'].lcp.baselineMs).toBe(4000);
    expect(updated.history.at(-1).reason).toBe('faster hero');
  });
});
