/**
 * Single source of truth for rate-limit response headers (#2576).
 *
 * Headers are a pure function of the limiter's decision object and one clock
 * reading, so the values a client sees can never disagree with the decision
 * that allowed or denied the request.
 */

export interface RateLimitDecisionLike {
  allowed: boolean;
  tier: string;
  policyName: string;
  remaining: number;
  resetAt: number;
  retryAfter: number;
  limit: number;
}

export function buildRateLimitHeaders(
  decision: RateLimitDecisionLike,
  now: number = Date.now(),
): Record<string, string> {
  const resetSeconds = Math.max(Math.ceil((decision.resetAt - now) / 1000), 0);
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(decision.limit),
    // A denied request has, by definition, nothing remaining.
    'RateLimit-Remaining': String(decision.allowed ? Math.max(decision.remaining, 0) : 0),
    'RateLimit-Reset': String(resetSeconds),
    'X-RateLimit-Policy': decision.policyName,
    'X-RateLimit-Tier': decision.tier,
  };
  if (!decision.allowed) {
    // Retry hint only on denials, never contradicting the reset value.
    const hint = decision.retryAfter > 0 ? decision.retryAfter : resetSeconds;
    headers['Retry-After'] = String(Math.max(Math.ceil(hint), 1));
  }
  return headers;
}
