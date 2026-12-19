import { describe, expect, it } from 'vitest';
import {
  PERF_BUDGET_VERSION,
  checkBudget,
  evaluateBudget,
  resolveMeasurementSource,
} from './budgets';

describe('web-vitals budgets', () => {
  it('exports a versioned budget policy', () => {
    expect(PERF_BUDGET_VERSION).toBe(1);
  });

  it('keeps the backwards-compatible boolean check', () => {
    expect(checkBudget('LCP', 2000, '/dashboard')).toBe(true);
    expect(checkBudget('LCP', 2600, '/dashboard')).toBe(false);
    expect(checkBudget('CLS', 0.05, '/dashboard')).toBe(true);
    expect(checkBudget('CLS', 0.2, '/dashboard')).toBe(false);
  });

  it('prefers a route-specific budget over the wildcard', () => {
    const budgets = [
      { metric: 'LCP' as const, route: '*', threshold: 2500 },
      { metric: 'LCP' as const, route: '/dashboard', threshold: 1800 },
    ];
    const evaluation = evaluateBudget('LCP', 2000, '/dashboard', {
      source: 'production',
      budgets,
    });
    expect(evaluation.threshold).toBe(1800);
    expect(evaluation.withinBudget).toBe(false);
    expect(evaluation.status).toBe('fail');
    expect(evaluation.overagePct).toBeCloseTo(11.111, 2);
  });

  it('only enforces budgets on production measurements', () => {
    const productionBreach = evaluateBudget('INP', 500, '/runs', { source: 'production' });
    expect(productionBreach).toMatchObject({
      withinBudget: false,
      enforced: true,
      status: 'fail',
    });
    expect(productionBreach.overagePct).toBeCloseTo(150, 6);

    for (const source of ['development', 'test', 'unknown'] as const) {
      const evaluation = evaluateBudget('INP', 500, '/runs', { source });
      expect(evaluation.withinBudget).toBe(false);
      expect(evaluation.enforced).toBe(false);
      expect(evaluation.status).toBe('advisory');
    }
  });

  it('reports a pass with zero overage when within budget', () => {
    const evaluation = evaluateBudget('TTFB', 400, '/', { source: 'production' });
    expect(evaluation.withinBudget).toBe(true);
    expect(evaluation.status).toBe('pass');
    expect(evaluation.overagePct).toBe(0);
  });

  it('does not fabricate a budget for unknown metrics', () => {
    const budgets = [{ metric: 'LCP' as const, route: '*', threshold: 2500 }];
    const evaluation = evaluateBudget('CLS', 99, '/', { source: 'production', budgets });
    expect(evaluation.withinBudget).toBe(true);
    expect(evaluation.status).toBe('pass');
    expect(evaluation.threshold).toBe(Number.POSITIVE_INFINITY);
  });

  it('maps NODE_ENV values to measurement sources', () => {
    expect(resolveMeasurementSource('production')).toBe('production');
    expect(resolveMeasurementSource('development')).toBe('development');
    expect(resolveMeasurementSource('test')).toBe('test');
    expect(resolveMeasurementSource(undefined)).toBe('unknown');
    expect(resolveMeasurementSource('staging')).toBe('unknown');
  });
});
