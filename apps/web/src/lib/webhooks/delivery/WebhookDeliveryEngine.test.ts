import { describe, it, expect, vi } from 'vitest';
import { IdempotencyManager } from './IdempotencyManager';
import { CircuitBreaker } from './CircuitBreaker';
import { DeliveryMetricsCollector, classifyDeliveryError, percentile } from './DeliveryMetricsCollector';
import { computeLatencyScore, scoreEndpointHealth } from './EndpointHealthScorer';
import { deliverWebhook, type DeliverTransport } from './WebhookDeliveryEngine';

const endpoint = 'https://receiver.example/hook';
const payload = { runId: 'run-1', severity: 'high' };

function buildEngine(overrides: {
  deliver?: DeliverTransport;
  circuit?: CircuitBreaker;
  policy?: boolean;
} = {}) {
  const idempotency = new IdempotencyManager();
  const circuit = overrides.circuit ?? new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 1000 });
  const metrics = new DeliveryMetricsCollector();
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const deliver = overrides.deliver ?? vi.fn(async () => ({ ok: true, statusCode: 200 }));
  return { idempotency, circuit, metrics, deliver, sleep, now, clock: () => clock };
}

describe('deliverWebhook', () => {
  it('delivers successfully, records metrics and suppresses duplicates', async () => {
    const deps = buildEngine();
    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'run.failed',
      payload,
      policy: { maxAttempts: 3, initialDelayMs: 10, jitter: 'none' },
    });

    expect(result.status).toBe('delivered');
    expect(result.attempts).toBe(1);
    expect(result.ackToken).toBeTruthy();
    expect(deps.metrics.snapshot()).toMatchObject({ total: 1, succeeded: 1, failed: 0, successRate: 1 });

    const duplicate = await deliverWebhook(deps, {
      endpoint,
      eventType: 'run.failed',
      payload,
      policy: { maxAttempts: 3, initialDelayMs: 10 },
    });
    expect(duplicate.status).toBe('suppressed-duplicate');
    expect(duplicate.error).toBe('already-delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('suppresses concurrent duplicate webhook deliveries', async () => {
    const deps = buildEngine();
    const request = {
      endpoint,
      eventType: 'run.failed',
      payload,
      policy: { maxAttempts: 3, initialDelayMs: 10, jitter: 'none' as const },
    };

    const [first, duplicate] = await Promise.all([
      deliverWebhook(deps, request),
      deliverWebhook(deps, request),
    ]);

    expect(first.status).toBe('delivered');
    expect(duplicate.status).toBe('suppressed-duplicate');
    expect(duplicate.error).toBe('already-in-flight');
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('retries retryable failures with policy backoff and succeeds', async () => {
    const deliver = vi
      .fn<DeliverTransport>()
      .mockResolvedValueOnce({ ok: false, statusCode: 503, error: 'unavailable' })
      .mockResolvedValueOnce({ ok: false, statusCode: 429, error: 'slow down' })
      .mockResolvedValueOnce({ ok: true, statusCode: 204 });
    const deps = buildEngine({ deliver });

    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'run.failed',
      payload,
      policy: { strategy: 'exponential', initialDelayMs: 100, maxAttempts: 4, jitter: 'none' },
    });

    expect(result.status).toBe('delivered');
    expect(result.attempts).toBe(3);
    expect(deps.sleep).toHaveBeenNthCalledWith(1, 100);
    expect(deps.sleep).toHaveBeenNthCalledWith(2, 200);
    expect(deps.metrics.endpointSnapshot(endpoint)).toMatchObject({ total: 3, succeeded: 1, failed: 2 });
  });

  it('does not retry non-retryable status codes and releases the claim', async () => {
    const deliver = vi.fn<DeliverTransport>().mockResolvedValue({ ok: false, statusCode: 400, error: 'bad request' });
    const deps = buildEngine({ deliver });

    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'x',
      payload,
      policy: { maxAttempts: 5, initialDelayMs: 100 },
    });

    expect(result.status).toBe('failed');
    expect(result.attempts).toBe(1);
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(result.record?.status).toBe('pending');
    expect(deps.metrics.endpointSnapshot(endpoint).errorsByCategory.client_error).toBe(1);
  });

  it('exhausts attempts and categorises errors', async () => {
    const deliver = vi.fn<DeliverTransport>().mockResolvedValue({ ok: false, statusCode: 500, error: 'boom' });
    const deps = buildEngine({ deliver });

    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'x',
      payload,
      policy: { strategy: 'linear', initialDelayMs: 50, maxAttempts: 3, jitter: 'none' },
    });

    expect(result.status).toBe('failed');
    expect(result.attempts).toBe(3);
    expect(deps.sleep).toHaveBeenNthCalledWith(1, 50);
    expect(deps.sleep).toHaveBeenNthCalledWith(2, 100);
    const snapshot = deps.metrics.snapshot();
    expect(snapshot.failed).toBe(3);
    expect(snapshot.errorsByCategory.server_error).toBe(3);
  });

  it('turns thrown transport errors into retryable network failures', async () => {
    const deliver = vi
      .fn<DeliverTransport>()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ ok: true, statusCode: 200 });
    const deps = buildEngine({ deliver });

    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'x',
      payload,
      policy: { maxAttempts: 2, initialDelayMs: 10 },
    });

    expect(result.status).toBe('delivered');
    expect(result.attempts).toBe(2);
    expect(deps.metrics.snapshot().errorsByCategory.network).toBe(1);
  });

  it('short-circuits when the circuit breaker is open', async () => {
    const circuit = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
    circuit.recordFailure(endpoint);
    const deps = buildEngine({ circuit });

    const result = await deliverWebhook(deps, { endpoint, eventType: 'x', payload });

    expect(result.status).toBe('circuit-open');
    expect(result.attempts).toBe(0);
    expect(deps.deliver).not.toHaveBeenCalled();
    // claim released so the event can be delivered after the breaker closes
    expect(deps.idempotency.reserve({ endpoint, eventType: 'x', payload }).acquired).toBe(true);
  });

  it('stops retrying once the breaker trips mid-delivery', async () => {
    const circuit = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
    const deliver = vi.fn<DeliverTransport>().mockResolvedValue({ ok: false, statusCode: 500, error: 'down' });
    const deps = buildEngine({ circuit, deliver });

    const result = await deliverWebhook(deps, {
      endpoint,
      eventType: 'x',
      payload,
      policy: { maxAttempts: 5, initialDelayMs: 1 },
    });

    expect(result.status).toBe('failed');
    expect(result.attempts).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe('DeliveryMetricsCollector and health score', () => {
  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 99)).toBe(100);
  });

  it('classifies errors consistently', () => {
    expect(classifyDeliveryError({ statusCode: 429 })).toBe('rate_limited');
    expect(classifyDeliveryError({ statusCode: 500 })).toBe('server_error');
    expect(classifyDeliveryError({ statusCode: 404 })).toBe('client_error');
    expect(classifyDeliveryError({ statusCode: 302 })).toBe('unknown');
    expect(classifyDeliveryError({ error: 'request timeout' })).toBe('timeout');
    expect(classifyDeliveryError({ error: 'AbortError' })).toBe('timeout');
    expect(classifyDeliveryError({ error: 'ECONNRESET' })).toBe('network');
    expect(classifyDeliveryError({})).toBe('unknown');
  });

  it('tracks per-endpoint stats with bounded samples', () => {
    const collector = new DeliveryMetricsCollector(2);
    collector.record({ endpoint: 'a', ok: true, latencyMs: 100 });
    collector.record({ endpoint: 'a', ok: true, latencyMs: 300 });
    collector.record({ endpoint: 'a', ok: false, statusCode: 503, latencyMs: 200 });
    collector.record({ endpoint: 'b', ok: true, latencyMs: 50 });

    const a = collector.endpointSnapshot('a');
    expect(a.total).toBe(3);
    expect(a.latency.count).toBe(2);
    expect(a.latency.p50).toBe(200);
    expect(a.latency.p95).toBe(300);
    expect(collector.snapshot()).toMatchObject({ total: 4, succeeded: 3, failed: 1 });
    expect(collector.endpoints().sort()).toEqual(['a', 'b']);
    expect(collector.endpointSnapshot('missing').total).toBe(0);
    collector.reset();
    expect(collector.snapshot().total).toBe(0);
  });

  it('scores health from success rate, p95 latency and circuit state', () => {
    const healthy = {
      total: 100,
      succeeded: 100,
      failed: 0,
      successRate: 1,
      latency: { count: 100, p50: 50, p95: 200, p99: 300, max: 400, avg: 80 },
      errorsByCategory: {
        timeout: 0, network: 0, rate_limited: 0, server_error: 0, client_error: 0, unknown: 0,
      },
    };
    expect(scoreEndpointHealth(healthy)).toMatchObject({ score: 100, status: 'healthy' });
    expect(computeLatencyScore(500)).toBe(1);
    expect(computeLatencyScore(5_500)).toBeCloseTo(0.5);
    expect(computeLatencyScore(12_000)).toBe(0);

    const degraded = scoreEndpointHealth({ ...healthy, successRate: 0.5 }, 'closed');
    expect(degraded.score).toBe(65);
    expect(degraded.status).toBe('degraded');

    const open = scoreEndpointHealth(healthy, 'open');
    expect(open.score).toBe(80);
    expect(open.status).toBe('degraded');

    const failed = scoreEndpointHealth(
      { ...healthy, successRate: 0, latency: { ...healthy.latency, p95: 20_000 } },
      'open',
    );
    expect(failed.score).toBe(0);
    expect(failed.status).toBe('unhealthy');

    const unknown = scoreEndpointHealth({ ...healthy, total: 0, successRate: 0 }, 'half-open');
    expect(unknown).toMatchObject({ score: 90, status: 'unknown' });
  });
});
