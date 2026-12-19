/**
 * Event ordering under multiple concurrent producers (#2593).
 * A seeded scheduler interleaves producers deterministically; the in-memory
 * adapter is wrapped to add scheduler-controlled latency before each append.
 */
import { describe, expect, it } from 'vitest';
import { EventBus } from './EventBus';
import { EventStore, InMemoryEventStoreAdapter, type EventStoreAdapter } from './EventStore';
import { detectSequenceGaps, type DomainEvent } from './DomainEvents';

/** mulberry32 — tiny seeded PRNG so every schedule is reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jitteredStore(seed: number) {
  const rand = rng(seed);
  const inner = new InMemoryEventStoreAdapter();
  const pending: Array<() => void> = [];
  const adapter: EventStoreAdapter = {
    async append(event) {
      await new Promise<void>((r) => pending.push(r)); // parked until the scheduler picks it
      return inner.append(event);
    },
    read: (o) => inner.read(o),
  };
  /** Release one parked append, chosen by the seeded PRNG, once all producers are parked. */
  async function pump(until: Promise<unknown>) {
    let done = false;
    void until.then(() => (done = true), () => (done = true));
    while (!done) {
      await new Promise((r) => setImmediate(r));
      if (pending.length) pending.splice(Math.floor(rand() * pending.length), 1)[0]();
    }
  }
  return { store: new EventStore(adapter, 1), inner, pump };
}

const AGGREGATES = ['run-a', 'run-b', 'run-c', 'run-d'];

async function runProducers(seed: number, perProducer: number) {
  const { store, pump } = jitteredStore(seed);
  const bus = new EventBus(store);
  const delivered: DomainEvent[] = [];
  bus.subscribe('collector', (e) => void delivered.push(e));
  // One producer per aggregate, plus two extra producers that write into shared aggregates.
  const producers = [...AGGREGATES, 'run-a', 'run-c'].map(async (aggregateId, p) => {
    for (let i = 0; i < perProducer; i++) {
      await bus.publish({ type: 'RunProgressed', aggregateId, aggregateType: 'run', payload: { p, i } });
    }
  });
  const all$ = Promise.all(producers);
  await pump(all$);
  await all$;
  return { all: await store.read({ limit: 10_000 }), delivered };
}

describe('per-aggregate ordering with parallel producers', () => {
  it.each([1, 7, 42, 1337])('seed %i: sequences are gap-free and dense per aggregate', async (seed) => {
    const { all } = await runProducers(seed, 12);
    expect(detectSequenceGaps(all)).toEqual([]);
    const counts = new Map<string, number>();
    for (const e of all) counts.set(e.aggregateId, (counts.get(e.aggregateId) ?? 0) + 1);
    expect(counts.get('run-b')).toBe(12);
    expect(counts.get('run-a')).toBe(24); // two producers share run-a
    expect(counts.get('run-c')).toBe(24);
  });

  it('within one producer, event order follows call order (payload i ascends per producer)', async () => {
    const { all } = await runProducers(99, 15);
    // Producer 1 (index 1) is the sole writer for run-b.
    const b = all.filter((e) => e.aggregateId === 'run-b').map((e) => e.payload.i as number);
    expect(b).toEqual([...b].sort((x, y) => x - y));
    // Shared aggregate: each producer's own events stay in order even when interleaved.
    for (const p of [0, 4]) {
      const mine = all.filter((e) => e.aggregateId === 'run-a' && e.payload.p === p).map((e) => e.payload.i as number);
      expect(mine).toEqual([...mine].sort((x, y) => x - y));
    }
  });

  it('subscribers see each aggregate in sequence order', async () => {
    const { delivered } = await runProducers(5, 10);
    expect(detectSequenceGaps(delivered)).toEqual([]);
  });

  it('the schedule is deterministic for a fixed seed', async () => {
    const a = (await runProducers(2024, 8)).all.map((e) => `${e.aggregateId}:${e.sequence}:${e.payload.p}:${e.payload.i}`);
    const b = (await runProducers(2024, 8)).all.map((e) => `${e.aggregateId}:${e.sequence}:${e.payload.p}:${e.payload.i}`);
    expect(a).toEqual(b);
  });
});

describe('cross-aggregate parallelism', () => {
  it('different aggregates interleave in the global log (not serialized per aggregate)', async () => {
    const { all } = await runProducers(11, 10);
    let switches = 0;
    for (let i = 1; i < all.length; i++) if (all[i].aggregateId !== all[i - 1].aggregateId) switches++;
    expect(switches).toBeGreaterThan(AGGREGATES.length);
  });

  it('a slow aggregate does not block another aggregate', async () => {
    const inner = new InMemoryEventStoreAdapter();
    let releaseSlow!: () => void;
    const gate = new Promise<void>((r) => (releaseSlow = r));
    const store = new EventStore({
      append: async (e) => {
        if (e.aggregateId === 'slow') await gate;
        return inner.append(e);
      },
      read: (o) => inner.read(o),
    }, 1);
    const slow = store.append({ type: 'RunStarted', aggregateId: 'slow', aggregateType: 'run', payload: {} });
    const fast = await store.append({ type: 'RunStarted', aggregateId: 'fast', aggregateType: 'run', payload: {} });
    expect(fast.sequence).toBe(1); // completed while 'slow' is still pending
    releaseSlow();
    expect((await slow).sequence).toBe(1);
  });

  it('idempotent retries from a second producer do not consume a sequence number', async () => {
    const { store, pump } = jitteredStore(3);
    const make = () => store.append({ type: 'RunCreated', aggregateId: 'x', aggregateType: 'run', payload: {}, idempotencyKey: 'k1' });
    const both = Promise.all([make(), make()]);
    await pump(both);
    const [a, b] = await both;
    expect(a.id).toBe(b.id);
    const next = store.append({ type: 'RunStarted', aggregateId: 'x', aggregateType: 'run', payload: {} });
    await pump(next);
    expect((await next).sequence).toBe(2);
  });
});

describe('detectSequenceGaps', () => {
  const ev = (aggregateId: string, sequence: number) => ({ aggregateId, sequence });
  it('accepts cross-aggregate interleaving', () => {
    expect(detectSequenceGaps([ev('a', 1), ev('b', 1), ev('a', 2), ev('b', 2)])).toEqual([]);
  });
  it('reports a missing event', () => {
    expect(detectSequenceGaps([ev('a', 1), ev('a', 3)])).toEqual([{ aggregateId: 'a', expected: 2, actual: 3 }]);
  });
  it('reports a missing first event, a duplicate and a reorder', () => {
    expect(detectSequenceGaps([ev('a', 2)])).toEqual([{ aggregateId: 'a', expected: 1, actual: 2 }]);
    expect(detectSequenceGaps([ev('a', 1), ev('a', 1)])).toEqual([{ aggregateId: 'a', expected: 2, actual: 1 }]);
    expect(detectSequenceGaps([ev('a', 1), ev('a', 3), ev('a', 2)]).length).toBeGreaterThan(0);
  });
  it('catches a gap injected into a real log (dropped event)', async () => {
    const { all } = await runProducers(8, 6);
    const dropped = all.filter((e) => !(e.aggregateId === 'run-b' && e.sequence === 3));
    expect(detectSequenceGaps(dropped)).toEqual([{ aggregateId: 'run-b', expected: 3, actual: 4 }]);
  });
});
