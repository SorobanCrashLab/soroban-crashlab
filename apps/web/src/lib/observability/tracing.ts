// W3C trace-context propagation and lightweight span helpers.
// OpenTelemetry exporters can consume these headers and attributes.
import { randomBytes } from 'crypto';

export interface SpanContext { traceId: string; spanId: string; parentSpanId?: string; sampled?: boolean }
export interface SpanAttributes extends Record<string, string | number | boolean | undefined> {}

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export function createTraceId(): string {
  return hex(16);
}

export function createSpanId(): string {
  return hex(8);
}

/** Deterministic sampling: same traceId always yields same decision. */
export function shouldSampleTrace(traceId: string, sampleRate = getTraceSampleRate()): boolean {
  if (sampleRate >= 1) return true;
  if (sampleRate <= 0) return false;
  // Use last 8 hex chars as a stable bucket.
  const bucket = parseInt(traceId.slice(-8), 16) / 0xffffffff;
  return bucket < sampleRate;
}

export function getTraceSampleRate(): number {
  const raw = process.env.CRASHLAB_TRACE_SAMPLE_RATE;
  if (raw == null || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0, n));
}

export function parseTraceparent(header: string | null): SpanContext | null {
  if (!header) return null;
  const parts = header.trim().split('-');
  if (parts.length !== 4 || parts[0] !== '00') return null;
  if (!/^([0-9a-f]{32})$/.test(parts[1]) || !/^([0-9a-f]{16})$/.test(parts[2])) return null;
  if (/^0{32}$/.test(parts[1]) || /^0{16}$/.test(parts[2])) return null;
  return { traceId: parts[1], spanId: parts[2], sampled: parts[3] === '01' };
}

export function formatTraceparent(context: SpanContext): string {
  const flags = context.sampled === false ? '00' : '01';
  return `00-${context.traceId}-${context.spanId}-${flags}`;
}

export function getOrCreateTraceContext(reqHeaders: Headers): SpanContext {
  const incoming = parseTraceparent(reqHeaders.get('traceparent'));
  if (incoming) {
    return { ...incoming, sampled: shouldSampleTrace(incoming.traceId) };
  }
  const headerTraceId = reqHeaders.get('x-trace-id');
  const traceId = headerTraceId && /^[0-9a-f]{32}$/i.test(headerTraceId) ? headerTraceId.toLowerCase() : createTraceId();
  return { traceId, spanId: createSpanId(), sampled: shouldSampleTrace(traceId) };
}

export class TraceSpan {
  constructor(public readonly name: string, public readonly context: SpanContext, public readonly attributes: SpanAttributes = {}) {}
  end(attributes: SpanAttributes = {}) { return { name: this.name, context: this.context, attributes: { ...this.attributes, ...attributes }, endedAt: new Date().toISOString() }; }
}

export function startSpan(name: string, attributes: SpanAttributes = {}, parent?: SpanContext): TraceSpan {
  const base = parent ?? { traceId: createTraceId(), spanId: createSpanId(), sampled: shouldSampleTrace('') };
  const sampled = base.sampled ?? shouldSampleTrace(base.traceId);
  return new TraceSpan(name, { traceId: base.traceId, spanId: createSpanId(), parentSpanId: base.spanId, sampled }, attributes);
}

export function traceHeaders(context: SpanContext): Record<string, string> {
  return {
    'x-trace-id': context.traceId,
    traceparent: formatTraceparent(context),
  };
}
