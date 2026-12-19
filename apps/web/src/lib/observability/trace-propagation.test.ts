import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { observabilityMiddleware } from './middleware';
import { logger } from './logger';
import { metrics } from './metrics';
import { formatTraceparent, parseTraceparent, shouldSampleTrace } from './tracing';

describe('trace propagation (#2542)', () => {
  const original = process.env.CRASHLAB_TRACE_SAMPLE_RATE;
  beforeEach(() => {
    process.env.CRASHLAB_TRACE_SAMPLE_RATE = '1';
    logger.clearContext();
  });
  afterEach(() => {
    if (original == null) delete process.env.CRASHLAB_TRACE_SAMPLE_RATE;
    else process.env.CRASHLAB_TRACE_SAMPLE_RATE = original;
    vi.restoreAllMocks();
  });

  it('propagates incoming traceparent across middleware response and logs', () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => logs.push(String(msg)));

    const traceId = '0123456789abcdef0123456789abcdef';
    const req = new NextRequest('http://localhost/api/runs', {
      headers: { traceparent: `00-${traceId}-0123456789abcdef-01` },
    });
    const res = observabilityMiddleware(req);

    expect(res.headers.get('x-trace-id')).toBe(traceId);
    const tp = res.headers.get('traceparent');
    expect(tp).toBeTruthy();
    expect(parseTraceparent(tp)?.traceId).toBe(traceId);

    const entries = logs.map((l) => JSON.parse(l));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.traceId).toBe(traceId);
      expect(entry.requestId).toBeTruthy();
    }
  });

  it('generates a trace id when none is provided and returns it in response headers', () => {
    const req = new NextRequest('http://localhost/api/health');
    const res = observabilityMiddleware(req);
    const traceId = res.headers.get('x-trace-id');
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(parseTraceparent(res.headers.get('traceparent'))?.traceId).toBe(traceId);
  });

  it('uses deterministic sampling for the same trace id', () => {
    process.env.CRASHLAB_TRACE_SAMPLE_RATE = '0';
    const traceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(shouldSampleTrace(traceId)).toBe(false);
    expect(shouldSampleTrace(traceId)).toBe(false);
    process.env.CRASHLAB_TRACE_SAMPLE_RATE = '1';
    expect(shouldSampleTrace(traceId)).toBe(true);
  });

  it('records metrics with consistent sampling decision', () => {
    process.env.CRASHLAB_TRACE_SAMPLE_RATE = '0';
    const req = new NextRequest('http://localhost/api/sampled');
    observabilityMiddleware(req);
    const m = metrics.getMetrics('/api/sampled');
    expect(m).toBeTruthy();
    expect(m?.requestCount).toBe(1);
    expect(m?.sampledRequestCount).toBe(0);
    expect(m?.durations.length).toBe(0);
  });
});
