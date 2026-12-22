import { describe, expect, it } from 'vitest';
import { buildRateLimitHeaders } from './rate-limit-headers';
import { RateLimitEngine, type RateLimitCheckResult } from './RateLimitEngine';

const base: RateLimitCheckResult = {
  allowed: true, tier: 'ip', policyName: 'default', remaining: 7,
  resetAt: 10_000, retryAfter: 0, limit: 10, used: 3,
};

describe('buildRateLimitHeaders', () => {
  it('mirrors an allowed decision and omits Retry-After', () => {
    const h = buildRateLimitHeaders(base, 4_000);
    expect(h['RateLimit-Limit']).toBe('10');
    expect(h['RateLimit-Remaining']).toBe('7');
    expect(h['RateLimit-Reset']).toBe('6');
    expect(h['Retry-After']).toBeUndefined();
  });

  it('denied decisions report zero remaining and a retry hint', () => {
    const h = buildRateLimitHeaders({ ...base, allowed: false, remaining: 3, retryAfter: 5 }, 4_000);
    expect(h['RateLimit-Remaining']).toBe('0');
    expect(h['Retry-After']).toBe('5');
  });

  it('falls back to reset when retryAfter is missing, never below 1s', () => {
    expect(buildRateLimitHeaders({ ...base, allowed: false, retryAfter: 0 }, 4_000)['Retry-After']).toBe('6');
    expect(buildRateLimitHeaders({ ...base, allowed: false, retryAfter: 0, resetAt: 0 }, 4_000)['Retry-After']).toBe('1');
  });

  it('never reports negative values', () => {
    const h = buildRateLimitHeaders({ ...base, remaining: -4, resetAt: 1 }, 4_000);
    expect(h['RateLimit-Remaining']).toBe('0');
    expect(h['RateLimit-Reset']).toBe('0');
  });

  it('engine 429 response headers derive from the same decision', () => {
    const engine = new RateLimitEngine();
    const d = { ...base, allowed: false, retryAfter: 9 };
    const res = engine.build429Response(d);
    expect(res.headers['Retry-After']).toBe('9');
    expect(res.headers['RateLimit-Remaining']).toBe('0');
    expect(res.retryAfter).toBe(9);
  });
});
