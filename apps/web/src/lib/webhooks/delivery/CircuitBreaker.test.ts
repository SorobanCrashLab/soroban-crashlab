import { describe, it, expect } from 'vitest';
import { CircuitBreaker } from './CircuitBreaker';
import {
  computeBaseDelayMs,
  computeRetryDelayMs,
  evaluateRetry,
  isRetryableStatus,
  normalizeRetryPolicy,
} from './RetryPolicyEngine';

describe('RetryPolicyEngine', () => {
  it('fills defaults and normalises maxDelay below initialDelay', () => {
    const policy = normalizeRetryPolicy({ initialDelayMs: 5000, maxDelayMs: 1000 });
    expect(policy.maxDelayMs).toBe(5000);
    expect(policy.maxAttempts).toBe(6);
    expect(policy.strategy).toBe('exponential');
  });

  it('computes exponential, linear and fixed backoff with a cap', () => {
    const exp = normalizeRetryPolicy({ strategy: 'exponential', initialDelayMs: 1000, multiplier: 2, maxDelayMs: 5000 });
    expect([1, 2, 3, 4].map((attempt) => computeBaseDelayMs(exp, attempt))).toEqual([1000, 2000, 4000, 5000]);

    const linear = normalizeRetryPolicy({ strategy: 'linear', initialDelayMs: 1000, maxDelayMs: 10_000 });
    expect([1, 2, 3].map((attempt) => computeBaseDelayMs(linear, attempt))).toEqual([1000, 2000, 3000]);

    const fixed = normalizeRetryPolicy({ strategy: 'fixed', initialDelayMs: 750 });
    expect([1, 2, 3].map((attempt) => computeBaseDelayMs(fixed, attempt))).toEqual([750, 750, 750]);
  });

  it('applies equal and full jitter deterministically with an injected random', () => {
    const base = normalizeRetryPolicy({ initialDelayMs: 1000, jitter: 'equal' });
    expect(computeRetryDelayMs(base, 1, () => 0)).toBe(500);
    expect(computeRetryDelayMs(base, 1, () => 1)).toBe(1000);

    const full = normalizeRetryPolicy({ initialDelayMs: 1000, jitter: 'full' });
    expect(computeRetryDelayMs(full, 1, () => 0.25)).toBe(250);
  });

  it('uses default retryable statuses unless custom codes are configured', () => {
    const policy = normalizeRetryPolicy();
    expect(isRetryableStatus(policy, undefined)).toBe(true);
    expect(isRetryableStatus(policy, 429)).toBe(true);
    expect(isRetryableStatus(policy, 503)).toBe(true);
    expect(isRetryableStatus(policy, 400)).toBe(false);
    expect(isRetryableStatus(policy, 404)).toBe(false);

    const custom = normalizeRetryPolicy({ retryableStatusCodes: [409, 425] });
    expect(isRetryableStatus(custom, 409)).toBe(true);
    expect(isRetryableStatus(custom, 425)).toBe(true);
    expect(isRetryableStatus(custom, 503)).toBe(false);
    expect(isRetryableStatus(custom, undefined)).toBe(true);
  });

  it('evaluates attempt budget and stop conditions', () => {
    const policy = normalizeRetryPolicy({ maxAttempts: 3, initialDelayMs: 100 });

    expect(evaluateRetry(policy, 1, 500)).toEqual({ retry: true, delayMs: 100, reason: 'retry-scheduled' });
    expect(evaluateRetry(policy, 3, 500)).toEqual({ retry: false, reason: 'attempts-exhausted' });
    expect(evaluateRetry(policy, 1, 400)).toEqual({ retry: false, reason: 'status-not-retryable' });
  });
});

describe('CircuitBreaker', () => {
  function makeClock(start = 0) {
    let now = start;
    return { now: () => now, advance: (ms: number) => { now += ms; } };
  }

  it('trips after consecutive failures and blocks while open', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker(
      { failureThreshold: 3, resetTimeoutMs: 60_000, halfOpenMaxCalls: 2, successThreshold: 2 },
      clock.now,
    );

    expect(breaker.canAttempt('https://a').allowed).toBe(true);
    breaker.recordFailure('https://a');
    breaker.recordFailure('https://a');
    expect(breaker.getState('https://a')).toBe('closed');

    breaker.recordFailure('https://a');
    expect(breaker.getState('https://a')).toBe('open');
    const blocked = breaker.canAttempt('https://a');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(60_000);
    expect(breaker.snapshot('https://a').nextRetryAt).toBe(new Date(60_000).toISOString());
  });

  it('resets the failure count after a success in closed state', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 1000 });
    breaker.recordFailure('e');
    breaker.recordSuccess('e');
    breaker.recordFailure('e');
    expect(breaker.getState('e')).toBe('closed');
  });

  it('isolates endpoints', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 1000 });
    breaker.recordFailure('a');
    expect(breaker.getState('a')).toBe('open');
    expect(breaker.getState('b')).toBe('closed');
    expect(breaker.canAttempt('b').allowed).toBe(true);
  });

  it('moves to half-open after timeout, limits probes and closes on enough successes', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker(
      { failureThreshold: 2, resetTimeoutMs: 1000, halfOpenMaxCalls: 2, successThreshold: 2 },
      clock.now,
    );
    breaker.recordFailure('e');
    breaker.recordFailure('e');
    expect(breaker.canAttempt('e').allowed).toBe(false);

    clock.advance(1000);
    expect(breaker.getState('e')).toBe('half-open');
    expect(breaker.canAttempt('e')).toMatchObject({ allowed: true, state: 'half-open' });
    // probe slot 1 still in flight; slot 2 allowed; slot 3 rejected
    expect(breaker.canAttempt('e').allowed).toBe(true);
    expect(breaker.canAttempt('e').allowed).toBe(false);

    breaker.recordSuccess('e');
    expect(breaker.getState('e')).toBe('half-open');
    breaker.recordSuccess('e');
    expect(breaker.getState('e')).toBe('closed');

    // closed again: next delivery allowed
    expect(breaker.canAttempt('e').allowed).toBe(true);
  });

  it('re-opens immediately when a half-open probe fails', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker(
      { failureThreshold: 2, resetTimeoutMs: 500, halfOpenMaxCalls: 1, successThreshold: 1 },
      clock.now,
    );
    breaker.recordFailure('e');
    breaker.recordFailure('e');
    clock.advance(500);
    expect(breaker.canAttempt('e').allowed).toBe(true);
    breaker.recordFailure('e');

    expect(breaker.getState('e')).toBe('open');
    const decision = breaker.canAttempt('e');
    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterMs).toBe(500);
  });

  it('validates configuration and supports reset', () => {
    expect(() => new CircuitBreaker({ failureThreshold: 0 })).toThrow();
    expect(() => new CircuitBreaker({ successThreshold: 0 })).toThrow();
    expect(() => new CircuitBreaker({ halfOpenMaxCalls: 0 })).toThrow();

    const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 1000 });
    breaker.recordFailure('a');
    breaker.recordFailure('b');
    breaker.reset('a');
    expect(breaker.getState('a')).toBe('closed');
    expect(breaker.getState('b')).toBe('open');
    breaker.reset();
    expect(breaker.getState('b')).toBe('closed');
  });
});
