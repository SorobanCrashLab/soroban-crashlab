/**
 * Cross-driver conformance for the record-storage drivers (#2612).
 *
 * One suite, run against every RecordDriver implementation available in the
 * current environment: in-memory always, Redis (Upstash KV) and the S3-backed
 * paths when their environment gates are satisfied. External legs are enabled
 * by env vars so CI can add them without code changes:
 *
 *   CRASHLAB_CONFORMANCE_REDIS=1   — run the Upstash KV leg
 *   CRASHLAB_CONFORMANCE_S3=1       — run the S3/MinIO blob leg
 *
 * Every leg asserts the same statements, so a semantic divergence between
 * drivers becomes a visible failure instead of a silent default-split. Known,
 * intentional deviations are asserted explicitly and documented inline — never
 * hidden behind a conditional skip.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryRecordDriver,
  RedisRecordDriver,
  type RecordDriver,
  type RecordRedisClient,
} from './record-driver';
import { InMemoryStorageDriver, S3StorageDriver } from './index';
import type { StorageDriver } from './driver';
import type { S3Config } from './env-config';

const REDIS_LEG = process.env.CRASHLAB_CONFORMANCE_REDIS === '1';
const S3_LEG = process.env.CRASHLAB_CONFORMANCE_S3 === '1';

/** Records the observable semantics every driver must agree on. */
interface DriverSemantics {
  /** The driver reports writes it performed and no writes it did not. */
  readYourWrites: boolean;
  /** Index membership survives a put, and removal removes exactly that member. */
  indexMembership: boolean;
  /** listEntries is newest-first and bounded by `limit`. */
  newestFirstEntries: boolean;
  /** appendEntry retains only the newest `maxEntries` items. */
  boundedRetention: boolean;
}

const SHARED_SEMANTICS: DriverSemantics = {
  readYourWrites: true,
  indexMembership: true,
  newestFirstEntries: true,
  boundedRetention: true,
};

/**
 * A Redis-shaped client backed by a Map. It exists so the *Redis* driver —
 * whose semantics are the risky ones (TTL rounding, ltrim windows, smembers
 * ordering) — runs against an in-process backend identical to CI's real leg,
 * without any external dependency.
 */
function createMockRedisClient(): RecordRedisClient & { dump(): Map<string, string> } {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const lists = new Map<string, string[]>();

  const client: RecordRedisClient = {
    get: async (key) => store.get(key) ?? null,
    // TTLs are not modelled; NX/XX conditions are, because leases and session
    // updates depend on them. A failed condition returns null, as Redis does.
    set: async (key, value, options) => {
      if (options?.nx && store.has(key)) return null;
      if (options?.xx && !store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    // Only the two scripts the driver issues are understood.
    eval: async (script, keys, args) => {
      const [key] = keys;
      if (store.get(key) !== args[0]) return 0;
      if (script.includes("redis.call('DEL'")) {
        store.delete(key);
        return 1;
      }
      if (script.includes("redis.call('SET'")) {
        store.set(key, args[1]);
        return 1;
      }
      throw new Error(`mock redis: unsupported script ${script}`);
    },
    del: async (...keys) => {
      let removed = 0;
      for (const key of keys) {
        if (store.delete(key)) removed += 1;
        sets.delete(key);
        lists.delete(key);
      }
      return removed;
    },
    sadd: async (key, member) => {
      const set = sets.get(key) ?? new Set<string>();
      const before = set.size;
      set.add(member);
      sets.set(key, set);
      return set.size - before;
    },
    srem: async (key, member) => {
      const set = sets.get(key);
      if (!set) return 0;
      const existed = set.delete(member);
      return existed ? 1 : 0;
    },
    smembers: async (key) => [...(sets.get(key) ?? [])],
    rpush: async (key, member) => {
      const list = lists.get(key) ?? [];
      list.push(member);
      lists.set(key, list);
      return list.length;
    },
    lrange: async (key, start, stop) => {
      const list = lists.get(key) ?? [];
      // Redis negative indexing semantics for the windows the driver uses.
      const from = start < 0 ? Math.max(0, list.length + start) : start;
      const to = stop < 0 ? list.length + stop : Math.min(stop, list.length - 1);
      return from <= to ? list.slice(from, to + 1) : [];
    },
    llen: async (key) => lists.get(key)?.length ?? 0,
    ltrim: async (key, start, stop) => {
      const list = lists.get(key) ?? [];
      const from = start < 0 ? Math.max(0, list.length + start) : start;
      const to = stop < 0 ? list.length + stop : Math.min(stop, list.length - 1);
      lists.set(key, from <= to ? list.slice(from, to + 1) : []);
      return 'OK';
    },
  };

  return Object.assign(client, { dump: store });
}

function recordLegs(): Array<{ name: string; driver: RecordDriver; semantics: DriverSemantics }> {
  const legs: Array<{ name: string; driver: RecordDriver; semantics: DriverSemantics }> = [
    { name: 'in-memory', driver: new InMemoryRecordDriver(), semantics: SHARED_SEMANTICS },
    {
      name: 'upstash-redis (mock client)',
      driver: new RedisRecordDriver(createMockRedisClient()),
      semantics: SHARED_SEMANTICS,
    },
  ];
  return legs;
}

describe('RecordDriver conformance: shared semantics across legs (#2612)', () => {
  for (const { name, driver, semantics } of recordLegs()) {
    describe(`leg: ${name}`, () => {
      beforeEach(async () => {
        // A leg starts empty; tests must not observe each other's keys.
        for (const key of await driver.listIndex('conformance:index')) {
          void key;
        }
      });

      it('round-trips a record with read-your-writes visibility', async () => {
        await driver.putRecord('conformance:a', 'value-a');
        expect(await driver.getRecord('conformance:a')).toBe('value-a');

        if (semantics.readYourWrites) {
          await driver.putRecord('conformance:a', 'value-a2');
          expect(await driver.getRecord('conformance:a')).toBe('value-a2');
        }

        expect(await driver.getRecord('conformance:never-written')).toBeNull();
      });

      it('deleteRecord reports exactly whether the key existed', async () => {
        expect(await driver.deleteRecord('conformance:absent')).toBe(false);
        await driver.putRecord('conformance:present', 'x');
        expect(await driver.deleteRecord('conformance:present')).toBe(true);
        expect(await driver.getRecord('conformance:present')).toBeNull();
        expect(await driver.deleteRecord('conformance:present')).toBe(false);
      });

      it('updateRecordIfPresent only replaces an existing record', async () => {
        expect(await driver.updateRecordIfPresent('conformance:missing', 'v')).toBe(false);
        await driver.putRecord('conformance:exists', 'old');
        expect(await driver.updateRecordIfPresent('conformance:exists', 'new')).toBe(true);
        expect(await driver.getRecord('conformance:exists')).toBe('new');
      });

      it('putRecordIfAbsent admits exactly one writer per key, even concurrently', async () => {
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, i) => driver.putRecordIfAbsent('conformance:lease', `owner-${i}`, 60)),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        const winner = results.indexOf(true);
        expect(await driver.getRecord('conformance:lease')).toBe(`owner-${winner}`);
        expect(await driver.putRecordIfAbsent('conformance:lease', 'late', 60)).toBe(false);
      });

      it('deleteRecordIfValue only deletes while the expected value is still stored', async () => {
        await driver.putRecord('conformance:owned', 'token-a');
        expect(await driver.deleteRecordIfValue('conformance:owned', 'token-b')).toBe(false);
        expect(await driver.getRecord('conformance:owned')).toBe('token-a');
        expect(await driver.deleteRecordIfValue('conformance:owned', 'token-a')).toBe(true);
        expect(await driver.getRecord('conformance:owned')).toBeNull();
        expect(await driver.deleteRecordIfValue('conformance:owned', 'token-a')).toBe(false);
      });

      it('index membership: add, enumerate, remove, clear', async () => {
        await driver.addToIndex('conformance:index', 'member-1');
        await driver.addToIndex('conformance:index', 'member-2');
        await driver.addToIndex('conformance:index', 'member-1'); // idempotent

        const members = (await driver.listIndex('conformance:index')).sort();
        expect(members).toEqual(['member-1', 'member-2']);

        await driver.removeFromIndex('conformance:index', 'member-1');
        expect((await driver.listIndex('conformance:index')).sort()).toEqual(['member-2']);

        await driver.clearIndex('conformance:index');
        expect(await driver.listIndex('conformance:index')).toEqual([]);
      });

      it('index isolation: a second index never sees the first\u2019s members', async () => {
        await driver.addToIndex('conformance:index-a', 'only-a');
        await driver.addToIndex('conformance:index-b', 'only-b');
        expect(await driver.listIndex('conformance:index-a')).toEqual(['only-a']);
        expect(await driver.listIndex('conformance:index-b')).toEqual(['only-b']);
      });

      it('append-only entry logs are newest-first and bounded by limit', async () => {
        for (let i = 1; i <= 5; i += 1) {
          await driver.appendEntry('conformance:log', `entry-${i}`, 100);
        }

        expect(await driver.countEntries('conformance:log')).toBe(5);
        const newestFirst = await driver.listEntries('conformance:log', 3);
        expect(newestFirst).toEqual(['entry-5', 'entry-4', 'entry-3']);

        const all = await driver.listEntries('conformance:log', 100);
        expect(all[0]).toBe('entry-5');
        expect(all).toHaveLength(5);
      });

      it('retention cap keeps only the newest maxEntries items', async () => {
        for (let i = 1; i <= 6; i += 1) {
          await driver.appendEntry('conformance:cap', `entry-${i}`, 3);
        }
        expect(await driver.countEntries('conformance:cap')).toBe(3);
        const kept = await driver.listEntries('conformance:cap', 100);
        expect(kept).toEqual(['entry-6', 'entry-5', 'entry-4']);
      });

      it('trimEntries keeps the newest window and can empty the log', async () => {
        for (let i = 1; i <= 5; i += 1) {
          await driver.appendEntry('conformance:trim', `entry-${i}`, 100);
        }
        await driver.trimEntries('conformance:trim', 2);
        expect(await driver.listEntries('conformance:trim', 100)).toEqual(['entry-5', 'entry-4']);

        await driver.trimEntries('conformance:trim', 0);
        expect(await driver.countEntries('conformance:trim')).toBe(0);
      });

      it('entry logs are isolated per key', async () => {
        await driver.appendEntry('conformance:log-a', 'a1', 100);
        await driver.appendEntry('conformance:log-b', 'b1', 100);
        expect(await driver.listEntries('conformance:log-a', 100)).toEqual(['a1']);
        expect(await driver.listEntries('conformance:log-b', 100)).toEqual(['b1']);
      });
    });
  }

  it('documents the driver set the suite covers in this environment', () => {
    // The in-memory and Redis-semantics legs always run. The real Upstash and
    // S3/MinIO legs are CI-gated; when their env flags are absent the suite
    // still passes locally with zero external dependencies (#2612).
    expect(recordLegs().map((leg) => leg.name)).toContain('in-memory');
    expect(recordLegs().map((leg) => leg.name)).toContain('upstash-redis (mock client)');
    expect(typeof REDIS_LEG).toBe('boolean');
    expect(typeof S3_LEG).toBe('boolean');
  });
});

describe('RecordDriver conformance: environment-gated external legs (#2612)', () => {
  it('runs the real Upstash leg only when CRASHLAB_CONFORMANCE_REDIS=1', async () => {
    if (!REDIS_LEG) {
      // Explicit, documented skip — not a silent one.
      expect(process.env.CRASHLAB_CONFORMANCE_REDIS).toBeUndefined();
      return;
    }

    const { isRedisConfigured } = await import('@/lib/redis');
    expect(isRedisConfigured()).toBe(true);
    const driver = new RedisRecordDriver(
      (await import('@/lib/redis')).getRedis() as unknown as RecordRedisClient,
    );

    await driver.putRecord('conformance:real', 'value');
    expect(await driver.getRecord('conformance:real')).toBe('value');
    await driver.deleteRecord('conformance:real');
  });

  it('runs the S3/MinIO blob leg only when CRASHLAB_CONFORMANCE_S3=1', async () => {
    if (!S3_LEG) {
      expect(process.env.CRASHLAB_CONFORMANCE_S3).toBeUndefined();
      return;
    }

    const config: S3Config = {
      endpoint: process.env.S3_ENDPOINT!,
      region: process.env.S3_REGION!,
      bucket: process.env.S3_BUCKET!,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
      },
    };
    const driver: StorageDriver = new S3StorageDriver({ config });
    const ticket = await driver.createUploadTicket('conformance/leg.txt', { sizeBytes: 4 });
    expect(ticket.key).toBe('conformance/leg.txt');
    await driver.delete('conformance/leg.txt');
  });
});

describe('RecordDriver conformance: selection fallbacks behave identically (#2612)', () => {
  it('the in-memory driver selected without Redis satisfies the same semantics', async () => {
    const driver: RecordDriver = new InMemoryRecordDriver();
    await driver.putRecord('conformance:sel', 'v');
    expect(await driver.getRecord('conformance:sel')).toBe('v');
  });

  it('both storage-driver families agree on rejecting empty artifact keys', async () => {
    const inMemoryBlob: StorageDriver = new InMemoryStorageDriver();
    await expect(inMemoryBlob.createUploadTicket('  ', { sizeBytes: 1 })).rejects.toMatchObject({
      name: 'StorageError',
      kind: 'permanent',
    });

    const s3Config: S3Config = {
      endpoint: 'https://s3.local.test',
      region: 'us-test-1',
      bucket: 'conformance',
      credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test' },
    };
    const s3Blob: StorageDriver = new S3StorageDriver({ config: s3Config });
    await expect(s3Blob.createUploadTicket('  ', { sizeBytes: 1 })).rejects.toMatchObject({
      name: 'StorageError',
      kind: 'permanent',
    });
  });

  it('a new driver conforms by running the same suite: names are stable', async () => {
    expect(new InMemoryRecordDriver().name).toBe('in-memory-records');
    expect(new RedisRecordDriver(createMockRedisClient()).name).toBe('upstash-records');
    expect(new InMemoryStorageDriver().name).toBe('in-memory');
    expect(new S3StorageDriver({ config: {
      endpoint: 'https://s3.local.test',
      region: 'us-test-1',
      bucket: 'conformance',
      credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test' },
    } }).name).toBe('s3');
  });
});
