/**
 * Per-endpoint retry policy evaluation (#2200).
 *
 * The legacy worker used one hard-coded exponential backoff for every
 * receiver. Endpoints now carry their own policy: backoff strategy, delay
 * bounds, attempt budget, timeout, and the status codes considered
 * retryable. Evaluation is pure/deterministic (apart from optional jitter)
 * so the delivery engine and the retry scheduler apply the same rules.
 */

import { z } from 'zod';

export type BackoffStrategy = 'exponential' | 'linear' | 'fixed';

export const retryPolicySchema = z.object({
  strategy: z.enum(['exponential', 'linear', 'fixed']).default('exponential'),
  initialDelayMs: z.number().int().min(0).max(3_600_000).default(1_000),
  maxDelayMs: z.number().int().min(0).max(86_400_000).default(300_000),
  multiplier: z.number().min(1).max(100).default(2),
  maxAttempts: z.number().int().min(1).max(50).default(6),
  timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
  retryableStatusCodes: z.array(z.number().int().min(100).max(599)).optional(),
  jitter: z.enum(['none', 'equal', 'full']).default('none'),
});

export type RetryPolicy = z.infer<typeof retryPolicySchema>;
export type RetryPolicyInput = z.input<typeof retryPolicySchema>;

export const DEFAULT_RETRY_POLICY: RetryPolicy = retryPolicySchema.parse({});

/** Validate and fill defaults; throws a ZodError on invalid input. */
export function normalizeRetryPolicy(input: RetryPolicyInput = {}): RetryPolicy {
  const policy = retryPolicySchema.parse(input);
  if (policy.maxDelayMs < policy.initialDelayMs) {
    return { ...policy, maxDelayMs: policy.initialDelayMs };
  }
  return policy;
}

/**
 * Base delay (before jitter) for attempt number `attempt` (1-based: the
 * delay *after* the first failed attempt uses attempt = 1).
 */
export function computeBaseDelayMs(policy: RetryPolicy, attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  let raw: number;
  switch (policy.strategy) {
    case 'fixed':
      raw = policy.initialDelayMs;
      break;
    case 'linear':
      raw = policy.initialDelayMs * safeAttempt;
      break;
    case 'exponential':
    default:
      raw = policy.initialDelayMs * Math.pow(policy.multiplier, safeAttempt - 1);
      break;
  }
  if (!Number.isFinite(raw)) return policy.maxDelayMs;
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(raw)));
}

/** Delay in ms after a failed attempt, applying the configured jitter. */
export function computeRetryDelayMs(
  policy: RetryPolicy,
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = computeBaseDelayMs(policy, attempt);
  if (base === 0 || policy.jitter === 'none') return base;
  if (policy.jitter === 'full') return Math.round(base * random());
  // equal jitter: half fixed, half random
  return Math.round(base / 2 + random() * (base / 2));
}

/**
 * Structural retryable status check. Network errors (no status) are always
 * retryable; when explicit codes are configured they fully replace the
 * default 429/5xx heuristic.
 */
export function isRetryableStatus(policy: RetryPolicy, statusCode?: number): boolean {
  if (statusCode === undefined) return true;
  if (policy.retryableStatusCodes && policy.retryableStatusCodes.length > 0) {
    return policy.retryableStatusCodes.includes(statusCode);
  }
  return statusCode === 429 || statusCode >= 500;
}

export interface RetryDecision {
  retry: boolean;
  delayMs?: number;
  reason:
    | 'attempts-exhausted'
    | 'status-not-retryable'
    | 'retry-scheduled';
}

/**
 * Decide what to do after `attemptsMade` attempts have failed.
 */
export function evaluateRetry(
  policy: RetryPolicy,
  attemptsMade: number,
  statusCode?: number,
  random: () => number = Math.random,
): RetryDecision {
  if (attemptsMade >= policy.maxAttempts) {
    return { retry: false, reason: 'attempts-exhausted' };
  }
  if (!isRetryableStatus(policy, statusCode)) {
    return { retry: false, reason: 'status-not-retryable' };
  }
  return {
    retry: true,
    delayMs: computeRetryDelayMs(policy, attemptsMade, random),
    reason: 'retry-scheduled',
  };
}
