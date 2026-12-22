import { describe, expect, it } from 'vitest';
import {
  API_CACHE,
  CACHE_VERSION,
  OFFLINE_FALLBACK,
  STATIC_CACHE,
  classifyRequest,
  isFresh,
  isObsoleteCache,
  managedCacheNames,
} from './cache-strategy';
import {
  acknowledge,
  enqueue,
  parseQueue,
  recordAttempt,
  replayableMutations,
  replayMutationQueue,
  serializeQueue,
} from './offline-queue';

describe('offline cache strategy', () => {
  it('classifies navigations, assets and API reads', () => {
    expect(classifyRequest('/runs/run-1')).toEqual({
      strategy: 'network-first', cacheName: `${CACHE_VERSION}-pages`, maxAgeMs: 86_400_000,
    });
    expect(classifyRequest('/_next/static/chunk.js')).toEqual({
      strategy: 'stale-while-revalidate', cacheName: STATIC_CACHE, maxAgeMs: 7 * 86_400_000,
    });
    expect(classifyRequest('/api/runs')).toEqual({
      strategy: 'network-first', cacheName: API_CACHE, maxAgeMs: 60_000,
    });
  });

  it('never caches mutations', () => {
    expect(classifyRequest('/api/runs', 'POST').strategy).toBe('never');
    expect(classifyRequest('/runs', 'DELETE').cacheName).toBe('');
  });

  it('checks freshness and cleans obsolete caches', () => {
    expect(isFresh(1000, 500, 1200)).toBe(true);
    expect(isFresh(1000, 100, 1200)).toBe(false);
    expect(isFresh(0, 500, 100)).toBe(false);
    expect(isObsoleteCache('crashlab-v0-static')).toBe(true);
    expect(isObsoleteCache(STATIC_CACHE)).toBe(false);
    expect(managedCacheNames()).toEqual([STATIC_CACHE, `${CACHE_VERSION}-pages`, API_CACHE]);
    expect(OFFLINE_FALLBACK).toBe('/offline.html');
  });
});

describe('offline mutation queue', () => {
  const base = { method: 'POST' as const, url: '/api/campaigns', idempotencyKey: 'k1', now: 100 };

  it('enqueues once per idempotency key and serializes', () => {
    const first = enqueue([], { ...base, id: 'm1' });
    expect(enqueue(first, { ...base, id: 'm2' })).toHaveLength(1);
    const parsed = parseQueue(serializeQueue(first));
    expect(parsed).toEqual(first);
  });

  it('acknowledges and retries with bounded attempts', () => {
    let queue = enqueue([], { ...base, id: 'm1' });
    expect(replayableMutations(queue)).toHaveLength(1);
    for (let i = 0; i < 5; i += 1) queue = recordAttempt(queue, 'm1');
    expect(replayableMutations(queue)).toHaveLength(0);
    expect(acknowledge(queue, 'm1')).toEqual([]);
  });

  it('survives reload and reconnect without replaying an acknowledged mutation twice', () => {
    let queue = enqueue([], { ...base, id: 'm1' });
    const applied = new Set<string>();

    queue = replayMutationQueue(queue, (mutation) => {
      if (applied.has(mutation.idempotencyKey)) return 'applied';
      applied.add(mutation.idempotencyKey);
      return 'retry';
    });
    expect(queue).toHaveLength(1);
    expect(queue[0].attempts).toBe(1);

    // Simulate process restart: serialize, reload, and reconnect.
    queue = parseQueue(serializeQueue(queue));
    queue = replayMutationQueue(queue, (mutation) => {
      // The server already observed the idempotency key; replay is acknowledged once.
      applied.add(mutation.idempotencyKey);
      return 'applied';
    });

    expect(queue).toEqual([]);
    expect([...applied]).toEqual(['k1']);
  });

  it('ignores malformed persisted queues', () => {
    expect(parseQueue('not json')).toEqual([]);
    expect(parseQueue('{"not":"an array"}')).toEqual([]);
    expect(parseQueue(null)).toEqual([]);
  });
});

describe('offline queue reconciliation (#2543)', () => {
  const base = { method: 'POST' as const, url: '/api/campaigns', body: '{"name":"x"}', now: 100 };

  it('replays exactly once after reconnect and does not duplicate on second reconcile', async () => {
    const { enqueueState, reconcileQueueState, serializeQueueState, parseQueueState } = await import('./offline-queue');
    let state = enqueueState({ entries: [], ackedKeys: [], conflicts: [] }, { ...base, id: 'm1', idempotencyKey: 'k1' });
    const calls: string[] = [];
    const sender = async (entry: { id: string }) => { calls.push(entry.id); return new Response('{}', { status: 201 }); };

    const first = await reconcileQueueState(state, sender);
    expect(calls).toEqual(['m1']);
    expect(first.state.entries).toHaveLength(0);
    expect(first.state.ackedKeys).toContain('k1');

    // Simulate reload: persisted acked keys survive.
    const reloaded = parseQueueState(serializeQueueState(first.state));
    const second = await reconcileQueueState(reloaded, sender);
    expect(calls).toEqual(['m1']); // no second send
    expect(second.state.entries).toHaveLength(0);

    // Re-enqueue same idempotency key after reload is ignored (no duplicate effect).
    const afterReloadEnqueue = enqueueState(reloaded, { ...base, id: 'm2', idempotencyKey: 'k1' });
    expect(afterReloadEnqueue.entries).toHaveLength(0);
  });

  it('surfaces conflicts and does not replay conflicted mutations', async () => {
    const { enqueueState, reconcileQueueState } = await import('./offline-queue');
    let state = enqueueState({ entries: [], ackedKeys: [], conflicts: [] }, { ...base, id: 'm1', idempotencyKey: 'k1' });
    const sender = async () => new Response('{"error":"already exists"}', { status: 409, headers: { 'content-type': 'application/json' } });

    const first = await reconcileQueueState(state, sender);
    expect(first.results[0]).toMatchObject({ id: 'm1', ok: false, conflict: true, status: 409 });
    expect(first.state.entries).toHaveLength(0);
    expect(first.state.conflicts).toHaveLength(1);
    expect(first.state.conflicts[0]).toMatchObject({ idempotencyKey: 'k1', status: 409 });

    // No replay after conflict.
    let calls = 0;
    const second = await reconcileQueueState(first.state, async () => { calls++; return new Response('{}', { status: 200 }); });
    expect(calls).toBe(0);
    expect(second.state.conflicts).toHaveLength(1);
  });

  it('retries transient failures but stops after max attempts', async () => {
    const { enqueueState, reconcileQueueState, replayableMutations: replayable } = await import('./offline-queue');
    let state = enqueueState({ entries: [], ackedKeys: [], conflicts: [] }, { ...base, id: 'm1', idempotencyKey: 'k1' });
    for (let i = 0; i < 5; i++) {
      const r = await reconcileQueueState(state, async () => { throw new Error('offline'); });
      state = r.state;
    }
    expect(replayable(state)).toHaveLength(0);
    expect(state.entries[0].attempts).toBe(5);
  });
});
