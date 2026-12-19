/**
 * Webhook delivery engine (#2200).
 *
 * Composes the per-endpoint reliability primitives:
 *
 *   1. IdempotencyManager  - duplicate suppression + receiver ack token
 *   2. CircuitBreaker      - stop hammering an endpoint that is down
 *   3. RetryPolicyEngine   - per-endpoint backoff / retryable status rules
 *   4. DeliveryMetrics     - latency, success rate, error categories
 *
 * The transport is injected (`deliver`) so the engine is independent of
 * fetch and trivially testable; the existing FetchWebhookDeliveryAdapter can
 * be adapted with a one-line closure.
 */

import type { IdempotencyManager, IdempotencyRecord } from './IdempotencyManager';
import type { CircuitBreaker } from './CircuitBreaker';
import { evaluateRetry, normalizeRetryPolicy, type RetryPolicy, type RetryPolicyInput } from './RetryPolicyEngine';
import type { DeliveryMetricsCollector } from './DeliveryMetricsCollector';

export interface DeliveryAttemptOutcome {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

export type DeliverTransport = (input: {
  endpoint: string;
  eventType: string;
  payload: unknown;
  timeoutMs: number;
  idempotencyKey: string;
}) => Promise<DeliveryAttemptOutcome>;

export interface DeliveryEngineDeps {
  idempotency: IdempotencyManager;
  circuit: CircuitBreaker;
  metrics: DeliveryMetricsCollector;
  deliver: DeliverTransport;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export interface DeliveryEngineRequest {
  endpoint: string;
  eventType: string;
  payload: unknown;
  policy?: RetryPolicyInput;
}

export interface DeliveryEngineResult {
  status: 'delivered' | 'suppressed-duplicate' | 'circuit-open' | 'failed';
  idempotencyKey: string;
  attempts: number;
  statusCode?: number;
  error?: string;
  ackToken?: string;
  record?: IdempotencyRecord;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function deliverWebhook(
  deps: DeliveryEngineDeps,
  request: DeliveryEngineRequest,
): Promise<DeliveryEngineResult> {
  const policy: RetryPolicy = normalizeRetryPolicy(request.policy);
  const reserve = deps.idempotency.reserve({
    endpoint: request.endpoint,
    eventType: request.eventType,
    payload: request.payload,
    now: new Date(deps.now?.() ?? Date.now()),
  });

  if (!reserve.acquired) {
    return {
      status: 'suppressed-duplicate',
      idempotencyKey: reserve.record.key,
      attempts: reserve.record.attempts,
      error: reserve.reason,
      record: reserve.record,
    };
  }

  const key = reserve.record.key;
  let attempts = 0;
  let lastOutcome: DeliveryAttemptOutcome = { ok: false, error: 'not attempted' };

  while (attempts < policy.maxAttempts) {
    const gate = deps.circuit.canAttempt(request.endpoint);
    if (!gate.allowed) {
      if (attempts === 0) {
        // Never even tried: release the claim so a later run can deliver it.
        deps.idempotency.releaseForRetry(key);
        return {
          status: 'circuit-open',
          idempotencyKey: key,
          attempts: 0,
          error: `circuit open (retry after ${gate.retryAfterMs ?? 0}ms)`,
        };
      }
      break;
    }

    attempts += 1;
    const startedAt = deps.now?.() ?? Date.now();
    try {
      lastOutcome = await deps.deliver({
        endpoint: request.endpoint,
        eventType: request.eventType,
        payload: request.payload,
        timeoutMs: policy.timeoutMs,
        idempotencyKey: key,
      });
    } catch (error) {
      lastOutcome = {
        ok: false,
        error: error instanceof Error ? error.message : 'delivery threw',
      };
    }
    const latencyMs = (deps.now?.() ?? Date.now()) - startedAt;

    deps.metrics.record({
      endpoint: request.endpoint,
      eventType: request.eventType,
      ok: lastOutcome.ok,
      statusCode: lastOutcome.statusCode,
      latencyMs,
      error: lastOutcome.error,
    });
    deps.idempotency.recordAttempt(key, lastOutcome.statusCode);

    if (lastOutcome.ok) {
      deps.circuit.recordSuccess(request.endpoint);
      const delivered = deps.idempotency.markDelivered(key, new Date(deps.now?.() ?? Date.now()));
      return {
        status: 'delivered',
        idempotencyKey: key,
        attempts,
        statusCode: lastOutcome.statusCode,
        ackToken: delivered?.ackToken,
      };
    }

    deps.circuit.recordFailure(request.endpoint);

    const decision = evaluateRetry(
      policy,
      attempts,
      lastOutcome.statusCode,
      deps.random ?? Math.random,
    );
    if (!decision.retry) break;

    // Another attempt remains: wait, then check the breaker again. If the
    // breaker is open the next iteration's gate breaks out of the loop.
    await (deps.sleep ?? defaultSleep)(decision.delayMs ?? 0);
  }

  const released = deps.idempotency.releaseForRetry(key);
  return {
    status: 'failed',
    idempotencyKey: key,
    attempts,
    statusCode: lastOutcome.statusCode,
    error: lastOutcome.error,
    record: released,
  };
}
