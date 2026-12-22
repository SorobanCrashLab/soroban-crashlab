import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRecordDriver, type RecordDriver } from '@/lib/storage/record-driver';

/**
 * Two independent "server instances" = two separate module graphs
 * (own module-level state) that share only the durable record store.
 */
type Instance = typeof import('./server-session');
const SECRET = 'multi-instance-test-secret-0123456789';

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

  it('tampered, wrong-provider and wrong-secret cookies are rejected on every instance', async () => {
    const cookie = (await a.issueServerSession('oidc', 'alice', SECRET))!;
    expect(await b.verifyServerSession('github', cookie, SECRET)).toBeNull();
    expect(await b.verifyServerSession('oidc', cookie, 'a-different-secret-entirely-0000')).toBeNull();
    expect(await b.verifyServerSession('oidc', cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0'), SECRET)).toBeNull();
  });
});
