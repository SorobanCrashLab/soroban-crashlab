import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRecordDriver, type RecordDriver } from '@/lib/storage/record-driver';

/**
 * Two independent "server instances" = two separate module graphs
 * (own module-level state) that share only the durable record store.
 */
type Instance = typeof import('./server-session');
const SECRET = 'multi-instance-test-secret-0123456789';

/** The store keys a cookie maps to: the session record and its revocation entry. */
function keysFor(cookie: string): { record: string; revoked: string } {
  const digest = createHash('sha256').update(cookie.slice(0, cookie.lastIndexOf('.'))).digest('hex');
  return { record: `auth:session:${digest}`, revoked: `auth:session-revoked:${digest}` };
}

/** The shared store with some operations failing, as during a partial outage. */
function withFaults(base: RecordDriver, faults: Partial<Record<keyof RecordDriver, (key: string) => boolean>>): RecordDriver {
  return new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      const shouldFail = faults[prop as keyof RecordDriver];
      if (typeof value !== 'function') return value;
      return (key: string, ...rest: unknown[]) => {
        if (shouldFail?.(key)) return Promise.reject(new Error(`store outage: ${String(prop)}`));
        return value.call(target, key, ...rest);
      };
    },
  });
}

async function bootInstance(driver: () => RecordDriver): Promise<Instance> {
  vi.resetModules();
  vi.doMock('@/lib/storage/record-driver', async (orig) => ({
    ...(await orig<typeof import('@/lib/storage/record-driver')>()),
    selectRecordDriver: () => driver(),
  }));
  return import('./server-session');
}

describe('session revocation across instances', () => {
  let shared: InMemoryRecordDriver;
  let current: RecordDriver;
  let a: Instance;
  let b: Instance;

  beforeEach(async () => {
    shared = new InMemoryRecordDriver();
    current = shared;
    // Each instance resolves the store through its own closure so we can
    // inject an outage into just one of them.
    a = await bootInstance(() => current);
    const driverB = shared;
    b = await bootInstance(() => driverB);
  });
  afterEach(() => { vi.doUnmock('@/lib/storage/record-driver'); vi.resetModules(); });

  it('a session issued on A is accepted on B', async () => {
    const cookie = await a.issueServerSession('oidc', 'alice', SECRET);
    expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBe('alice');
  });

  it('logout on A is immediately visible on B (no stale acceptance)', async () => {
    const cookie = await a.issueServerSession('oidc', 'alice', SECRET);
    // Warm B so any local cache would be primed.
    expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBe('alice');
    expect(await a.invalidateServerSession('oidc', cookie, SECRET)).toBe(true);
    expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
    expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
  });

  it('revocation from B is visible on A and a second logout is a no-op', async () => {
    const cookie = await b.issueServerSession('oidc', 'bob', SECRET);
    expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBe('bob');
    expect(await b.invalidateServerSession('oidc', cookie, SECRET)).toBe(true);
    expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
    expect(await a.invalidateServerSession('oidc', cookie, SECRET)).toBe(false);
  });

  it('revoking one session does not affect another session of the same user', async () => {
    const s1 = await a.issueServerSession('oidc', 'alice', SECRET);
    const s2 = await b.issueServerSession('oidc', 'alice', SECRET);
    await a.invalidateServerSession('oidc', s1, SECRET);
    expect(await b.verifyServerSession('oidc', s1, SECRET)).toBeNull();
    expect(await a.verifyServerSession('oidc', s2, SECRET)).toBe('alice');
  });

  it('login rotation on A revokes the previous cookie on B', async () => {
    const old = await a.issueServerSession('oidc', 'alice', SECRET);
    const fresh = await a.issueServerSession('oidc', 'alice', SECRET, old);
    expect(await b.verifyServerSession('oidc', old, SECRET)).toBeNull();
    expect(await b.verifyServerSession('oidc', fresh, SECRET)).toBe('alice');
  });

  it('a session revoked by expiry on one instance is rejected on the other', async () => {
    const t0 = 1_000_000;
    const cookie = await a.issueServerSession('oidc', 'alice', SECRET, null, t0);
    const late = t0 + a.SESSION_IDLE_TIMEOUT_MS + 1;
    expect(await b.verifyServerSession('oidc', cookie, SECRET, late)).toBeNull();
    expect(await a.verifyServerSession('oidc', cookie, SECRET, t0 + 1)).toBeNull(); // record was purged
  });

  it('fails closed when the store is unavailable: nothing is accepted from local state', async () => {
    const cookie = await a.issueServerSession('oidc', 'alice', SECRET);
    expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBe('alice'); // would prime any cache
    current = {
      ...shared,
      name: 'down',
      getRecord: async () => { throw new Error('store outage'); },
      updateRecordIfPresent: async () => { throw new Error('store outage'); },
      deleteRecord: async () => { throw new Error('store outage'); },
      putRecord: async () => { throw new Error('store outage'); },
    } as unknown as RecordDriver;
    expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
  });

  it('logout during an outage rejects instead of reporting success; session stays revocable after recovery', async () => {
    const cookie = await a.issueServerSession('oidc', 'alice', SECRET);
    const healthy = current;
    current = { ...shared, deleteRecord: async () => { throw new Error('store outage'); } } as unknown as RecordDriver;
    await expect(a.invalidateServerSession('oidc', cookie, SECRET)).rejects.toThrow();
    current = healthy;
    expect(await a.invalidateServerSession('oidc', cookie, SECRET)).toBe(true);
    expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
  });

  it('issuing a session during an outage throws rather than minting a local-only session', async () => {
    current = { ...shared, putRecord: async () => { throw new Error('store outage'); } } as unknown as RecordDriver;
    await expect(a.issueServerSession('oidc', 'alice', SECRET)).rejects.toBeInstanceOf(a.DurableSessionStorageError);
  });

  describe('shared revocation list (#2524)', () => {
    const revokedKey = (key: string) => key.startsWith('auth:session-revoked:');

    it('logout on A writes a revocation entry that B consults, bounded by the session lifetime', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
        const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
        vi.setSystemTime(new Date('2026-03-01T02:00:00.000Z'));
        expect(await a.invalidateServerSession('oidc', cookie, SECRET)).toBe(true);
        expect(JSON.parse((await shared.getRecord(keysFor(cookie).revoked))!)).toMatchObject({ reason: 'logout' });
        expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();

        // The entry lives exactly as long as the session could have: 12h from issue.
        vi.setSystemTime(new Date('2026-03-01T11:59:00.000Z'));
        expect(await shared.getRecord(keysFor(cookie).revoked)).not.toBeNull();
        vi.setSystemTime(new Date('2026-03-01T12:00:01.000Z'));
        expect(await shared.getRecord(keysFor(cookie).revoked)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a revoked session stays dead on every instance even if a lagging write re-creates its record', async () => {
      const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
      const { record } = keysFor(cookie);
      const snapshot = (await shared.getRecord(record))!;
      expect(await a.invalidateServerSession('oidc', cookie, SECRET)).toBe(true);

      await shared.putRecord(record, snapshot, 3600); // e.g. a replica that missed the delete
      expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
      expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
      expect(await shared.getRecord(record)).toBeNull(); // the resurrected record is dropped
    });

    it('fails closed when the revocation list is unreadable, even though the session record is readable', async () => {
      const cookie = await a.issueServerSession('oidc', 'alice', SECRET);
      current = withFaults(shared, { getRecord: revokedKey });
      expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
      current = shared;
      expect(await a.verifyServerSession('oidc', cookie, SECRET)).toBe('alice');
    });

    it('logout is refused when the revocation cannot be recorded, and leaves no half-revoked state', async () => {
      const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
      current = withFaults(shared, { putRecord: revokedKey });
      await expect(a.revokeServerSession('oidc', cookie, SECRET)).rejects.toBeInstanceOf(a.DurableSessionStorageError);
      expect(await shared.getRecord(keysFor(cookie).record)).not.toBeNull();
      current = shared;
      expect(await a.revokeServerSession('oidc', cookie, SECRET)).toMatchObject({ revoked: true, identity: 'alice' });
      expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
    });

    it('once the revocation is recorded the session is dead, even if deleting its record then fails', async () => {
      const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
      current = withFaults(shared, { deleteRecord: () => true });
      await expect(a.invalidateServerSession('oidc', cookie, SECRET)).rejects.toThrow();
      expect(await shared.getRecord(keysFor(cookie).record)).not.toBeNull();
      expect(await b.verifyServerSession('oidc', cookie, SECRET)).toBeNull();
    });

    it('revocation reports a non-secret session reference and the identity for the audit trail', async () => {
      const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
      const result = await b.revokeServerSession('oidc', cookie, SECRET);
      expect(result).toEqual({ revoked: true, identity: 'alice', session: keysFor(cookie).record.slice(13, 29) });
      expect(cookie).not.toContain(result.session!);
      expect(await b.revokeServerSession('oidc', cookie, SECRET)).toMatchObject({ revoked: false });
    });

    it('login rotation puts the previous session on the revocation list', async () => {
      const old = (await a.issueServerSession('oidc', 'alice', SECRET))!;
      const snapshot = (await shared.getRecord(keysFor(old).record))!;
      await a.issueServerSession('oidc', 'alice', SECRET, old);
      expect(JSON.parse((await shared.getRecord(keysFor(old).revoked))!)).toMatchObject({ reason: 'rotation' });
      await shared.putRecord(keysFor(old).record, snapshot, 3600);
      expect(await b.verifyServerSession('oidc', old, SECRET)).toBeNull();
    });
  });

  it('tampered, wrong-provider and wrong-secret cookies are rejected on every instance', async () => {
    const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
    expect(await b.verifyServerSession('github', cookie, SECRET)).toBeNull();
    expect(await b.verifyServerSession('oidc', cookie, 'a-different-secret-entirely-0000')).toBeNull();
    expect(await b.verifyServerSession('oidc', cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0'), SECRET)).toBeNull();
  });
});
