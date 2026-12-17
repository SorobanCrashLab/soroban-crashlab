/**
 * Harness tests for the production-build performance budget gate (HRD-085).
 *
 * These exercise the same pure helpers the CI job runs through
 * `scripts/perf-harness.mjs --check`, so a regression in comparison or ratchet
 * behaviour fails `web-gate` before it can reach a build.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOLERANCES,
  diffBudgets,
  ratchetBudgets,
  validateBudgetFile,
} from '../../../scripts/perf-harness-lib.mjs';

const WEB_DIR = path.resolve(__dirname, '../../..');
const baselineFile = JSON.parse(
  fs.readFileSync(path.join(WEB_DIR, 'perf-budgets.json'), 'utf8'),
) as {
  version: number;
  generatedAt: string;
  source: string;
  routes: Record<string, { firstLoadJsGzip: number }>;
};

describe('committed perf baseline', () => {
  it('is a valid, reviewable production-build baseline', () => {
    expect(validateBudgetFile(baselineFile)).toEqual([]);
    expect(baselineFile.version).toBe(1);
    expect(Date.parse(baselineFile.generatedAt)).not.toBeNaN();
    // Measured from the optimized build manifests, never a dev server.
    expect(baselineFile.source).toBe('client-reference-manifest');
    expect(Object.keys(baselineFile.routes).length).toBeGreaterThan(0);
  });
});

describe('diffBudgets — regressions fail', () => {
  const baseline = {
    '/dashboard': { firstLoadJsGzip: 1000, lcpMs: 2000 },
  };

  it('passes when production measurements match the baseline', () => {
    const result = diffBudgets(baseline, {
      '/dashboard': { firstLoadJsGzip: 1000, lcpMs: 2000 },
    });
    expect(result.ok).toBe(true);
    expect(result.regressions).toEqual([]);
  });

  it('fails a size regression beyond the tolerance', () => {
    const result = diffBudgets(baseline, {
      '/dashboard': { firstLoadJsGzip: 1001, lcpMs: 2000 },
    });
    expect(result.ok).toBe(false);
    expect(result.regressions).toEqual([
      expect.objectContaining({
        route: '/dashboard',
        metric: 'firstLoadJsGzip',
        budget: 1000,
        measured: 1001,
        tolerancePct: DEFAULT_TOLERANCES.sizePct,
      }),
    ]);
  });

  it('honours a reviewed tolerance override', () => {
    const tolerated = { ...DEFAULT_TOLERANCES, sizePct: 5 };
    const within = diffBudgets(
      baseline,
      { '/dashboard': { firstLoadJsGzip: 1050 } },
      { tolerances: tolerated },
    );
    expect(within.ok).toBe(true);

    const beyond = diffBudgets(
      baseline,
      { '/dashboard': { firstLoadJsGzip: 1051 } },
      { tolerances: tolerated },
    );
    expect(beyond.ok).toBe(false);
  });

  it('treats timing movement as advisory unless timing enforcement is requested', () => {
    const measured = { '/dashboard': { firstLoadJsGzip: 1000, lcpMs: 5000 } };

    const advisory = diffBudgets(baseline, measured);
    expect(advisory.ok).toBe(true);
    expect(advisory.advisory).toHaveLength(1);

    const enforced = diffBudgets(baseline, measured, { enforceTiming: true });
    expect(enforced.ok).toBe(false);
    expect(enforced.regressions[0].metric).toBe('lcpMs');
  });

  it('fails when a budgeted route is missing from the measurement', () => {
    const result = diffBudgets(baseline, {});
    expect(result.ok).toBe(false);
    expect(result.missingRoutes).toEqual(['/dashboard']);

    const relaxed = diffBudgets(baseline, {}, { requireAllRoutes: false });
    expect(relaxed.ok).toBe(true);
  });

  it('fails when a measured route has no committed budget', () => {
    const result = diffBudgets(baseline, {
      '/dashboard': { firstLoadJsGzip: 1000, lcpMs: 2000 },
      '/new-route': { firstLoadJsGzip: 500 },
    });
    expect(result.ok).toBe(false);
    expect(result.missingRoutes).toEqual(['/new-route']);
  });

  it('requires runtime metrics only when the server/browser job asks for it', () => {
    const measured = { '/dashboard': { firstLoadJsGzip: 1000, lcpMs: 2000 } };
    expect(diffBudgets(baseline, measured, { requireRuntime: true }).ok).toBe(false);
    expect(diffBudgets(baseline, measured, { requireRuntime: true }).missingMetrics.length).toBeGreaterThan(0);
  });
});

describe('ratchetBudgets — baselines stay reviewable', () => {
  it('adds budgets for newly measured routes', () => {
    const result = ratchetBudgets({}, { '/new': { firstLoadJsGzip: 1000 } });
    expect(result.blocked).toEqual([]);
    expect(result.changes).toEqual([
      expect.objectContaining({ route: '/new', metric: 'firstLoadJsGzip', kind: 'add' }),
    ]);
    expect((result.routes as Record<string, { firstLoadJsGzip: number }>)['/new'].firstLoadJsGzip).toBeGreaterThanOrEqual(1000);
  });

  it('ratchets a value down when the measurement improves beyond tolerance', () => {
    const result = ratchetBudgets(
      { '/a': { firstLoadJsGzip: 2000 } },
      { '/a': { firstLoadJsGzip: 1000 } },
    );
    expect(result.blocked).toEqual([]);
    expect(result.changes[0].kind).toBe('decrease');
    expect((result.routes as Record<string, { firstLoadJsGzip: number }>)['/a'].firstLoadJsGzip).toBeLessThan(2000);
  });

  it('refuses an unreviewed budget increase', () => {
    const result = ratchetBudgets(
      { '/a': { firstLoadJsGzip: 1000 } },
      { '/a': { firstLoadJsGzip: 5000 } },
    );
    expect(result.changes).toEqual([]);
    expect(result.blocked).toEqual([
      expect.objectContaining({ route: '/a', metric: 'firstLoadJsGzip', previous: 1000 }),
    ]);
    expect((result.routes as Record<string, { firstLoadJsGzip: number }>)['/a'].firstLoadJsGzip).toBe(1000);
  });

  it('accepts a reviewed increase and records the reason', () => {
    const result = ratchetBudgets(
      { '/a': { firstLoadJsGzip: 1000 } },
      { '/a': { firstLoadJsGzip: 5000 } },
      { allowIncrease: true, reason: 'new editor bundle' },
    );
    expect(result.blocked).toEqual([]);
    expect(result.changes[0]).toMatchObject({
      kind: 'increase',
      reason: 'new editor bundle',
    });
  });
});

describe('validateBudgetFile', () => {
  it('reports actionable errors for malformed baselines', () => {
    expect(validateBudgetFile(null)).toEqual(['perf-budgets.json must be an object']);
    expect(validateBudgetFile({ version: 2, routes: {} })).toEqual(
      expect.arrayContaining(['version must be 1', 'routes must not be empty']),
    );
    expect(
      validateBudgetFile({
        version: 1,
        routes: { dashboard: { firstLoadJsGzip: -1 } },
      }),
    ).toEqual(
      expect.arrayContaining([
        'route "dashboard" must start with /',
        'route "dashboard" needs a positive firstLoadJsGzip',
      ]),
    );
  });
});
