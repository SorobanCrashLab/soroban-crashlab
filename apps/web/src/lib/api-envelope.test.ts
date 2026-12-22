import { describe, expect, it } from 'vitest';
import { errorResponse, successResponse } from './api-response-utils';
import { EnvelopeValidationError, parseApiEnvelope, serializeError, serializeSuccess } from './api-envelope';

describe('api envelope boundary', () => {
  it('route helpers emit the versioned envelope', async () => {
    const ok = await successResponse({ a: 1 }, { total: 3 }).json();
    expect(ok).toEqual({ version: 1, data: { a: 1 }, total: 3 });
    const res = errorResponse('nope', 404);
    expect(await res.json()).toEqual({ version: 1, error: 'nope', code: 'NOT_FOUND' });
  });

  it('round-trips through the validator', () => {
    expect(parseApiEnvelope(serializeSuccess([1], 1))).toEqual({ ok: true, data: [1], total: 1 });
    expect(parseApiEnvelope(serializeError('x', 429))).toEqual({ ok: false, error: 'x', code: 'RATE_LIMITED' });
  });

  it('accepts legacy unversioned bodies but rejects bad shapes', () => {
    expect(parseApiEnvelope({ data: 1 })).toEqual({ ok: true, data: 1, total: undefined });
    for (const bad of [null, [], 'x', { version: 2, data: 1 }, { version: 1 }, { data: 1, junk: true }, { error: '' }, { data: 1, total: -1 }]) {
      expect(() => parseApiEnvelope(bad)).toThrow(EnvelopeValidationError);
    }
  });

  it('serializers refuse invalid payloads', () => {
    expect(() => serializeSuccess(undefined)).toThrow(EnvelopeValidationError);
    expect(() => serializeError('', 500)).toThrow(EnvelopeValidationError);
    expect(() => serializeSuccess(1, -5)).toThrow(EnvelopeValidationError);
  });
});
