import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRecordDriver } from '@/lib/storage/record-driver';
import { createCronLock, createInMemoryCronLock } from '@/lib/cron/lock';
import { claimEffects, createEffectLedger } from '@/lib/cron/effect-ledger';
import { evaluateTick } from '@/lib/cron/tick-evaluator';
import type { Schedule, ScheduledRun } from '@/lib/cron/schedule-store';
import { createWorkflowRule, SAMPLE_EVENTS, simulateWorkflowRule, workflowRuleInputSchema } from './rules';
import { AutomationStore } from './store';

const T0 = new Date('2026-03-01T08:00:00.000Z');

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(T0); });
afterEach(() => vi.useRealTimers());

/** A job guarded by the lease: records one effect per successful execution. */
async function runGuarded(
  lock: ReturnType<typeof createInMemoryCronLock>,
  id: string,
  effects: string[],
  work: () => Promise<void>,
  signal?: AbortSignal,
): Promise<'ran' | 'skipped' | 'cancelled'> {
  if (!(await lock.acquire(id))) return 'skipped';
  try {
    await work();
    if (signal?.aborted) return 'cancelled'; // cancelled jobs produce no effect
    effects.push(id);
    return 'ran';
  } finally {
    await lock.release(id);
  }
}

const slow = (ms: number) => () => new Promise<void>((r) => setTimeout(r, ms));

describe('overlapping scheduled executions', () => {
  it('only one of N overlapping ticks runs; the rest are skipped (no duplicate effects)', async () => {
    const lock = createInMemoryCronLock();
    const effects: string[] = [];
    const runs = Array.from({ length: 5 }, () => runGuarded(lock, 'tick', effects, slow(1000)));
    await vi.advanceTimersByTimeAsync(1000);
    const results = await Promise.all(runs);
    expect(results.filter((r) => r === 'ran')).toHaveLength(1);
    expect(results.filter((r) => r === 'skipped')).toHaveLength(4);
    expect(effects).toEqual(['tick']);
  });

  it('lease is released after completion so the next tick can run', async () => {
    const lock = createInMemoryCronLock();
    const effects: string[] = [];
    const first = runGuarded(lock, 'tick', effects, slow(10));
    await vi.advanceTimersByTimeAsync(10);
    await first;
    expect(await lock.isLocked('tick')).toBe(false);
    const second = runGuarded(lock, 'tick', effects, slow(10));
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toBe('ran');
    expect(effects).toEqual(['tick', 'tick']);
  });

  it('lease is released when the job throws', async () => {
    const lock = createInMemoryCronLock();
    await expect(runGuarded(lock, 'tick', [], async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await lock.acquire('tick')).toBe(true);
  });

  it('lease expiry: a stuck holder loses the lease after the TTL and a new run may start', async () => {
    const lock = createInMemoryCronLock();
    expect(await lock.acquire('tick')).toBe(true);
    vi.setSystemTime(new Date(T0.getTime() + 59_000));
    expect(await lock.acquire('tick')).toBe(false); // still held
    expect(await lock.isLocked('tick')).toBe(true);
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    expect(await lock.isLocked('tick')).toBe(false); // expired
    expect(await lock.acquire('tick')).toBe(true);
  });

  it('locks are independent per id', async () => {
    const lock = createInMemoryCronLock();
    expect(await lock.acquire('a')).toBe(true);
    expect(await lock.acquire('b')).toBe(true);
    expect(await lock.acquire('a')).toBe(false);
  });

  it('cancellation: an aborted slow job releases the lease and records no effect', async () => {
    const lock = createInMemoryCronLock();
    const effects: string[] = [];
    const ctl = new AbortController();
    const run = runGuarded(lock, 'tick', effects, slow(5000), ctl.signal);
    await vi.advanceTimersByTimeAsync(100);
    ctl.abort();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await run).toBe('cancelled');
    expect(effects).toEqual([]);
    expect(await lock.isLocked('tick')).toBe(false);
  });

  it('overlapping tick evaluations over the same history create each run once', () => {
    const schedule: Schedule = {
      id: 's1', name: 'x', cron: '*/30 * * * *', enabled: true,
      createdAt: '2026-03-01T08:00:00.000Z', updatedAt: '2026-03-01T08:00:00.000Z', lastRunAt: null,
    };
    const now = new Date('2026-03-01T08:30:10.000Z');
    // Two workers read the same snapshot, evaluate concurrently, then merge by idempotency key.
    const a = evaluateTick({ schedules: [schedule], history: [], now });
    const b = evaluateTick({ schedules: [schedule], history: [], now });
    const merged = new Map<string, ScheduledRun>();
    for (const r of [...a.created, ...b.created]) merged.set(r.idempotencyKey ?? r.id, r);
    expect(a.created[0].idempotencyKey).toBe(b.created[0].idempotencyKey);
    expect(merged.size).toBe(1);
  });
});

describe('distributed leases across scheduler instances (#2525)', () => {
  it('only one of N instances sharing the store acquires the lease', async () => {
    const shared = new InMemoryRecordDriver();
    const instances = Array.from({ length: 6 }, () => createCronLock(shared));
    const acquired = await Promise.all(instances.map((lock) => lock.acquire('tick')));
    expect(acquired.filter(Boolean)).toHaveLength(1);
  });

  it('a slow job on one instance makes the next scheduled run on another skip, then it runs after release', async () => {
    const shared = new InMemoryRecordDriver();
    const a = createCronLock(shared);
    const b = createCronLock(shared);
    const effects: string[] = [];
    const slowRun = runGuarded(a, 'tick', effects, slow(90_000));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await runGuarded(b, 'tick', effects, slow(10))).toBe('skipped');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await slowRun).toBe('ran');
    const next = runGuarded(b, 'tick', effects, slow(10));
    await vi.advanceTimersByTimeAsync(10);
    expect(await next).toBe('ran');
  });

  it('an expired lease is taken over, and the old holder cannot release the new holder\'s lease', async () => {
    const shared = new InMemoryRecordDriver();
    const a = createCronLock(shared, { ttlSeconds: 60 });
    const b = createCronLock(shared, { ttlSeconds: 60 });
    expect(await a.acquire('tick')).toBe(true);
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    expect(await b.acquire('tick')).toBe(true);
    await a.release('tick'); // late release from the lapsed holder
    expect(await a.isLocked('tick')).toBe(true);
    expect(await createCronLock(shared).acquire('tick')).toBe(false);
    await b.release('tick');
    expect(await a.isLocked('tick')).toBe(false);
  });

  it('a release without a prior acquire is a no-op', async () => {
    const shared = new InMemoryRecordDriver();
    const holder = createCronLock(shared);
    expect(await holder.acquire('tick')).toBe(true);
    await createCronLock(shared).release('tick');
    expect(await holder.isLocked('tick')).toBe(true);
  });

  it('effects are keyed: a holder that outlived its lease cannot re-apply an effect its successor applied', async () => {
    const shared = new InMemoryRecordDriver();
    const ledger = createEffectLedger(shared);
    const applied: string[] = [];
    const apply = async (owner: string, keys: string[]) => {
      const { claimed } = await claimEffects(ledger, keys, (key) => key, owner);
      applied.push(...claimed);
    };
    // Both executions computed the same slot; they race to apply it.
    await Promise.all([
      apply('instance-a', ['schedule:s1:1000', 'schedule:s2:1000']),
      apply('instance-b', ['schedule:s1:1000', 'schedule:s2:1000']),
    ]);
    expect(applied.sort()).toEqual(['schedule:s1:1000', 'schedule:s2:1000']);
    const late = await claimEffects(ledger, ['schedule:s1:1000', 'schedule:s1:2000'], (key) => key, 'instance-a');
    expect(late).toEqual({ claimed: ['schedule:s1:2000'], duplicates: ['schedule:s1:1000'] });
  });

  it('scheduled-run idempotency keys from overlapping evaluations collide, so one claim wins', async () => {
    const schedule: Schedule = {
      id: 's1', name: 'x', cron: '*/30 * * * *', enabled: true,
      createdAt: '2026-03-01T08:00:00.000Z', updatedAt: '2026-03-01T08:00:00.000Z', lastRunAt: null,
    };
    const ledger = createEffectLedger(new InMemoryRecordDriver());
    const now = new Date('2026-03-01T08:30:10.000Z');
    const [first, second] = await Promise.all(
      ['a', 'b'].map((owner) =>
        claimEffects(ledger, evaluateTick({ schedules: [schedule], history: [], now }).created, (run) => run.idempotencyKey, owner),
      ),
    );
    expect(first.claimed.length + second.claimed.length).toBe(1);
    expect(first.duplicates.length + second.duplicates.length).toBe(1);
  });

  it('a store outage fails the claim rather than applying an unkeyed effect', async () => {
    const down = new InMemoryRecordDriver();
    down.putRecordIfAbsent = async () => { throw new Error('store outage'); };
    await expect(claimEffects(createEffectLedger(down), ['k'], (key) => key, 'a')).rejects.toThrow('store outage');
    await expect(createCronLock(down).acquire('tick')).rejects.toThrow('store outage');
  });
});

describe('AutomationStore under concurrent writes', () => {
  const rule = (id: string) => createWorkflowRule(
    workflowRuleInputSchema.parse({
      name: `Rule ${id}`, trigger: 'crash.created',
      conditions: [{ field: 'severity', operator: 'equals', value: 'critical' }],
      actions: [{ type: 'notify', value: 'On-call' }],
    }), id, '2026-01-01T00:00:00.000Z', 'alice');

  it('parallel saves of distinct rules all persist with a consistent index', async () => {
    const store = new AutomationStore(new InMemoryRecordDriver());
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.saveRule('alice', rule(`r${i}`), true)));
    const ids = (await store.listRules('alice')).map((r) => r.id).sort();
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('parallel deletes of the same rule remove it exactly once', async () => {
    const store = new AutomationStore(new InMemoryRecordDriver());
    await store.saveRule('alice', rule('r1'), true);
    const results = await Promise.all([1, 2, 3].map(() => store.deleteRule('alice', 'r1')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.listRules('alice')).toEqual([]);
  });

  it('concurrent dry-run executions are all recorded, never perform side effects, and stay bounded', async () => {
    const store = new AutomationStore(new InMemoryRecordDriver());
    const result = simulateWorkflowRule(rule('r1'), SAMPLE_EVENTS[0]);
    await Promise.all(Array.from({ length: 30 }, () => store.appendExecution('alice', result, 'alice')));
    const list = await store.listExecutions('alice', 100);
    expect(list).toHaveLength(30);
    expect(list.every((e) => e.sideEffectsPerformed === false)).toBe(true);
    expect(await store.listExecutions('bob')).toEqual([]);
  });
});
