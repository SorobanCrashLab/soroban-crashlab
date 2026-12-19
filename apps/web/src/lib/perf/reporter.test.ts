import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERF_METRICS_ENDPOINT, buildVitalPayload, reportVital } from './reporter';

const metric = { name: 'LCP' as const, value: 2600, route: '/dashboard' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('perf reporter', () => {
  it('tags payloads with the measurement source and budget evaluation', () => {
    const production = buildVitalPayload(metric, { source: 'production' });
    expect(production.source).toBe('production');
    expect(production.budget).toMatchObject({
      metric: 'LCP',
      withinBudget: false,
      enforced: true,
      status: 'fail',
    });

    const development = buildVitalPayload(metric, { source: 'development' });
    expect(development.source).toBe('development');
    expect(development.budget).toMatchObject({
      withinBudget: false,
      enforced: false,
      status: 'advisory',
    });
  });

  it('posts the payload to the perf metrics endpoint with keepalive', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    reportVital(metric, 1, { source: 'production', fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(PERF_METRICS_ENDPOINT);
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(JSON.parse(String(init.body))).toMatchObject({
      name: 'LCP',
      value: 2600,
      route: '/dashboard',
      source: 'production',
      budget: { status: 'fail' },
    });
  });

  it('respects the sample rate', () => {
    const fetchImpl = vi.fn();
    reportVital(metric, 0, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('swallows transport failures so reporting never breaks the page', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    expect(() =>
      reportVital(metric, 1, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).not.toThrow();
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
