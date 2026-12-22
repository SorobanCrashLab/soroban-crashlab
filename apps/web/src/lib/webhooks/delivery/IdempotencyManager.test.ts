import { describe, it, expect } from 'vitest';
import {
  IdempotencyManager,
  canonicalJson,
  createInMemoryIdempotencyGateway,
  deriveIdempotencyKey,
} from './IdempotencyManager';

describe('IdempotencyManager', () => {
  const endpoint = 'https://receiver.example/hook';
  const payload = { b: 2, a: 1 };

  it('canonicalises payload key order and derives stable keys', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(deriveIdempotencyKey(endpoint, { a: 1, b: 2 })).toBe(
      deriveIdempotencyKey(endpoint, { b: 2, a: 1 }),
    );
    expect(deriveIdempotencyKey(endpoint, payload)).not.toBe(
      deriveIdempotencyKey('https://other.example/hook', payload),
    );
    expect(deriveIdempotencyKey(endpoint, payload)).toMatch(/^whk_[a-f0-9]{64}$/);
  });

  it('reserves once and rejects a duplicate while in-flight', () => {
    const manager = new IdempotencyManager();
    const first = manager.reserve({ endpoint, eventType: 'run.failed', payload });
    expect(first.acquired).toBe(true);

    const second = manager.reserve({ endpoint, eventType: 'run.failed', payload });
    expect(second.acquired).toBe(false);
    if (!second.acquired) expect(second.reason).toBe('already-in-flight');
  });

  it('marks delivered with a token and suppresses further deliveries', () => {
    const manager = new IdempotencyManager(createInMemoryIdempotencyGateway(), () => 'tok-123');
    const reserved = manager.reserve({ endpoint, eventType: 'run.failed', payload });
    if (!reserved.acquired) throw new Error('expected reservation');

    const delivered = manager.markDelivered(reserved.record.key);
    expect(delivered?.status).toBe('delivered');
    expect(delivered?.ackToken).toBe('tok-123');

    const duplicate = manager.reserve({ endpoint, eventType: 'run.failed', payload });
    expect(duplicate.acquired).toBe(false);
    if (!duplicate.acquired) expect(duplicate.reason).toBe('already-delivered');
  });

  it('acknowledges only with the right token and is idempotent', () => {
    const manager = new IdempotencyManager(createInMemoryIdempotencyGateway(), () => 'good-token');
    const reserved = manager.reserve({ endpoint, eventType: 'x', payload });
    if (!reserved.acquired) throw new Error('expected reservation');
    const key = reserved.record.key;

    expect(manager.acknowledge(key, 'wrong-token')).toBe(false);
    expect(manager.acknowledge(key, 'good-token-extra')).toBe(false);

    manager.markDelivered(key);
    expect(manager.acknowledge(key, 'wrong-token')).toBe(false);
    expect(manager.acknowledge(key, 'good-token')).toBe(true);
    expect(manager.get(key)?.status).toBe('acknowledged');
    // second ack is idempotent
    expect(manager.acknowledge(key, 'good-token')).toBe(true);

    const third = manager.reserve({ endpoint, eventType: 'x', payload });
    expect(third.acquired).toBe(false);
    if (!third.acquired) expect(third.reason).toBe('already-acknowledged');
  });

  it('releases an in-flight claim after a retryable failure', () => {
    const manager = new IdempotencyManager();
    const first = manager.reserve({ endpoint, eventType: 'x', payload });
    if (!first.acquired) throw new Error('expected reservation');
    const released = manager.releaseForRetry(first.record.key);
    expect(released?.status).toBe('pending');

    const retry = manager.reserve({ endpoint, eventType: 'x', payload });
    expect(retry.acquired).toBe(true);
    if (retry.acquired) expect(retry.record.attempts).toBe(2);
  });

  it('does not release a delivered record for retry or replay', () => {
    const manager = new IdempotencyManager();
    const reserved = manager.reserve({ endpoint, eventType: 'x', payload });
    if (!reserved.acquired) throw new Error('expected reservation');
    manager.markDelivered(reserved.record.key);

    expect(manager.releaseForRetry(reserved.record.key)).toBeUndefined();
    expect(manager.reopenForReplay(reserved.record.key)).toBeUndefined();
  });

  it('reopens a pending record for operator replay', () => {
    const manager = new IdempotencyManager();
    const reserved = manager.reserve({ endpoint, eventType: 'x', payload });
    if (!reserved.acquired) throw new Error('expected reservation');
    manager.releaseForRetry(reserved.record.key);

    expect(manager.reopenForReplay(reserved.record.key)?.status).toBe('pending');
    expect(manager.get('whk_missing')).toBeUndefined();
    expect(manager.recordAttempt('missing', 500)).toBeUndefined();
  });
});
