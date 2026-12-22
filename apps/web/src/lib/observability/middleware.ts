// Issue #1844/#2542: Request middleware for trace correlation and metrics collection
import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { logger } from './logger';
import { metrics } from './metrics';
import { formatTraceparent, getOrCreateTraceContext, shouldSampleTrace, startSpan, traceHeaders } from './tracing';

export function observabilityMiddleware(req: NextRequest): NextResponse {
  const requestId = req.headers.get('x-request-id') || randomUUID();
  const traceContext = getOrCreateTraceContext(req.headers);
  const traceId = traceContext.traceId;
  const sampled = traceContext.sampled ?? shouldSampleTrace(traceId);
  const route = req.nextUrl.pathname;

  // Set correlation IDs in logger context (propagated to all logs/reports)
  logger.setContext({ requestId, traceId, route, sampled });

  const startTime = Date.now();
  const span = startSpan(`HTTP ${req.method}`, { 'http.method': req.method, 'http.route': route, 'campaign.id': req.headers.get('x-campaign-id') ?? undefined }, { ...traceContext, sampled });

  if (sampled) {
    logger.info('Request started', {
      method: req.method,
      url: req.url,
      userAgent: req.headers.get('user-agent'),
    });
  }

  // Continue with request
  const response = NextResponse.next();

  // Add correlation headers to response so clients/engine can propagate the same trace.
  response.headers.set('x-request-id', requestId);
  const headers = traceHeaders({ ...span.context, sampled });
  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
  // Keep traceparent consistent with span context
  response.headers.set('traceparent', formatTraceparent({ ...span.context, sampled }));

  // Record metrics
  const durationMs = Date.now() - startTime;
  const isError = response.status >= 400;

  metrics.recordRequest(route, durationMs, isError, { traceId, sampled });

  span.end({ 'http.status_code': response.status, 'duration_ms': durationMs });
  if (sampled) {
    logger.info('Request completed', {
      status: response.status,
      durationMs,
      traceId: span.context.traceId,
      spanId: span.context.spanId,
    });
  }

  // Clear context after request
  logger.clearContext();

  return response;
}
