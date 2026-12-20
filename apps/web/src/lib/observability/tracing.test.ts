import { describe, expect, it } from 'vitest';
import { createTraceContext, formatTraceparent, parseTraceparent, startSpan } from './tracing';

describe('trace context propagation', () => {
  it('preserves an incoming trace through API response and engine span', () => {
    const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const parent = parseTraceparent(incoming);
    expect(parent?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');

    const span = startSpan('HTTP POST /api/runs', { 'http.route': '/api/runs' }, parent ?? undefined);
    expect(span.context.traceId).toBe(parent?.traceId);
    expect(formatTraceparent(span.context)).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  it('creates valid trace and span identifiers and rejects malformed context', () => {
    const context = createTraceContext();
    expect(context.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(context.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
  });

  it('keeps trace IDs identical in API, engine and structured log fields', () => {
    const apiContext = parseTraceparent('00-11111111111111111111111111111111-2222222222222222-01')!;
    const engineSpan = startSpan('engine.replay', {}, apiContext);
    const logFields = { traceId: engineSpan.context.traceId, spanId: engineSpan.context.spanId };

    expect(logFields.traceId).toBe(apiContext.traceId);
    expect(logFields).not.toHaveProperty('claude');
  });
});
