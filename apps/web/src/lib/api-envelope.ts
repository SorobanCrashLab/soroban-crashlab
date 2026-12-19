/**
 * Versioned API response envelope with runtime validation (#2573).
 *
 * Success: `{ version: 1, data, total? }`
 * Error:   `{ version: 1, error: string, code: string }`
 *
 * Serializers validate before emitting; `parseApiEnvelope` validates at the
 * client boundary so ad-hoc shapes are rejected instead of trusted.
 */
import { z } from 'zod';

export const API_ENVELOPE_VERSION = 1 as const;

export const successEnvelopeSchema = z.object({
  version: z.literal(API_ENVELOPE_VERSION).optional(),
  data: z.unknown().refine((v) => v !== undefined, 'data is required'),
  total: z.number().int().nonnegative().optional(),
}).strict();

export const errorEnvelopeSchema = z.object({
  version: z.literal(API_ENVELOPE_VERSION).optional(),
  error: z.string().min(1),
  code: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
}).passthrough();

export class EnvelopeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeValidationError';
  }
}

/** Stable machine-readable code for a bare HTTP status. */
export function defaultErrorCode(status: number): string {
  const map: Record<number, string> = {
    400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND',
    409: 'CONFLICT', 422: 'VALIDATION_ERROR', 429: 'RATE_LIMITED',
    500: 'INTERNAL_ERROR', 501: 'NOT_IMPLEMENTED', 502: 'BAD_GATEWAY', 503: 'SERVICE_UNAVAILABLE',
  };
  return map[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST');
}

export function serializeSuccess<T>(data: T, total?: number) {
  const body = { version: API_ENVELOPE_VERSION, data, ...(total !== undefined ? { total } : {}) };
  const parsed = successEnvelopeSchema.safeParse(body);
  if (!parsed.success) throw new EnvelopeValidationError(`Invalid success envelope: ${parsed.error.message}`);
  return body;
}

export function serializeError(error: string, status: number, code?: string) {
  const body = { version: API_ENVELOPE_VERSION, error, code: code ?? defaultErrorCode(status) };
  const parsed = errorEnvelopeSchema.safeParse(body);
  if (!parsed.success) throw new EnvelopeValidationError(`Invalid error envelope: ${parsed.error.message}`);
  return body;
}

export type ParsedEnvelope =
  | { ok: true; data: unknown; total?: number }
  | { ok: false; error: string; code?: string };

/** Validate an untrusted JSON body. Throws EnvelopeValidationError on bad shape. */
export function parseApiEnvelope(json: unknown): ParsedEnvelope {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new EnvelopeValidationError('Response body is not an envelope object');
  }
  const obj = json as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== API_ENVELOPE_VERSION) {
    throw new EnvelopeValidationError(`Unsupported envelope version: ${String(obj.version)}`);
  }
  if ('error' in obj) {
    const e = errorEnvelopeSchema.safeParse(obj);
    if (!e.success) throw new EnvelopeValidationError(`Invalid error envelope: ${e.error.message}`);
    return { ok: false, error: e.data.error, code: e.data.code };
  }
  const s = successEnvelopeSchema.safeParse(obj);
  if (!s.success) throw new EnvelopeValidationError(`Invalid success envelope: ${s.error.message}`);
  return { ok: true, data: s.data.data, total: s.data.total };
}
