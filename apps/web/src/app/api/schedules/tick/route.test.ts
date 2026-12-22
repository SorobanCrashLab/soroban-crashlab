import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/schedules/tick/route';
import {
  createCronLock,
  createInMemoryCronLock,
  getCronLock,
  SCHEDULER_TICK_LEASE,
  setCronLock,
} from '@/lib/cron/lock';
import { getSchedulerState, resetSchedulerState } from '@/app/api/schedules/_store';
import { InMemoryRecordDriver, resetRecordDriver, setRecordDriver } from '@/lib/storage/record-driver';

describe('POST /api/schedules/tick', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env = { ...originalEnv };
    process.env.CRASHLAB_CRON_SECRET = 'test-secret';
    resetSchedulerState();
    setRecordDriver(new InMemoryRecordDriver());
    setCronLock(createInMemoryCronLock());
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
    resetRecordDriver();
    setCronLock(null);
  });

  it('returns 401 without Authorization header', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
    });

    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it('returns 401 with invalid Authorization header', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-secret' },
    });

    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it('returns 401 with wrong scheme', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Basic dGVzdDp0ZXN0' },
    });

    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it('accepts valid Bearer token', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);
  });

  it('returns 409 when lock is held (concurrent tick)', async () => {
    const lock = getCronLock();

    await lock.acquire(SCHEDULER_TICK_LEASE);

    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
    });

    const response = await POST(request);
    expect(response.status).toBe(409);

    await lock.release(SCHEDULER_TICK_LEASE);
  });

  it('is idempotent for same time slot', async () => {
    const request1 = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
      body: JSON.stringify({ now: '2026-01-01T00:00:00.000Z' }),
    });

    const response1 = await POST(request1);
    expect(response1.status).toBe(200);
    const data1 = await response1.json();
    expect(data1.data.idempotent).not.toBe(true);

    // Second call with same time should be idempotent
    const request2 = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
      body: JSON.stringify({ now: '2026-01-01T00:00:00.000Z' }),
    });

    const response2 = await POST(request2);
    expect(response2.status).toBe(200);
    const data2 = await response2.json();
    expect(data2.data.idempotent).toBe(true);
  });

  it('advances schedules on tick', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
      body: JSON.stringify({ now: '2026-03-01T03:00:00.000Z' }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.data).toHaveProperty('created');
    expect(data.data).toHaveProperty('schedules');
    expect(data.data).toHaveProperty('history');
    expect(data.data).toHaveProperty('evaluatedAt');
    expect(Array.isArray(data.data.created)).toBe(true);
    expect(Array.isArray(data.data.schedules)).toBe(true);
    expect(Array.isArray(data.data.history)).toBe(true);
  });

  it('works without CRASHLAB_CRON_SECRET in development', async () => {
    delete process.env.CRASHLAB_CRON_SECRET;

    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
    });

    const response = await POST(request);
    // Should work in development without secret
    expect(response.status).toBe(200);
  });

  it('accepts time override in request body', async () => {
    const request = new NextRequest('http://localhost/api/schedules/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
      body: JSON.stringify({ now: '2026-03-01T03:00:00.000Z' }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.data.evaluatedAt).toBe('2026-03-01T03:00:00.000Z');
  });
});

describe('POST /api/schedules/tick under overlap across instances (#2525)', () => {
  const originalEnv = process.env;
  let shared: InMemoryRecordDriver;

  const tick = (now: string) =>
    POST(
      new NextRequest('http://localhost/api/schedules/tick', {
        method: 'POST',
        headers: { authorization: 'Bearer test-secret' },
        body: JSON.stringify({ now }),
      }),
    );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T03:00:00.000Z'));
    process.env = { ...originalEnv, CRASHLAB_CRON_SECRET: 'test-secret' };
    resetSchedulerState();
    // One shared store stands in for Upstash KV; this process is instance A.
    shared = new InMemoryRecordDriver();
    setRecordDriver(shared);
    setCronLock(createCronLock(shared));
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
    resetRecordDriver();
    setCronLock(null);
  });

  it('a slow tick still running on instance B blocks the next slot on instance A', async () => {
    const instanceB = createCronLock(shared);
    // B started the 03:00 tick and is still working when the 03:01 tick fires.
    expect(await instanceB.acquire(SCHEDULER_TICK_LEASE)).toBe(true);

    const overlapping = await tick('2026-03-01T03:01:00.000Z');
    expect(overlapping.status).toBe(409);
    expect(getSchedulerState().history).toEqual([]);

    await instanceB.release(SCHEDULER_TICK_LEASE);
    expect((await tick('2026-03-01T03:01:00.000Z')).status).toBe(200);
  });

  it('a lease lapsed by a stalled holder expires and the next tick proceeds', async () => {
    const stalled = createCronLock(shared);
    expect(await stalled.acquire(SCHEDULER_TICK_LEASE)).toBe(true);
    vi.setSystemTime(new Date('2026-03-01T03:01:01.000Z'));

    expect((await tick('2026-03-01T03:01:01.000Z')).status).toBe(200);
    // The stalled holder's late release must not free a lease it no longer owns.
    expect(await getCronLock().acquire(SCHEDULER_TICK_LEASE)).toBe(true);
    await stalled.release(SCHEDULER_TICK_LEASE);
    expect(await shared.getRecord(`cron:lease:${SCHEDULER_TICK_LEASE}`)).not.toBeNull();
    await getCronLock().release(SCHEDULER_TICK_LEASE);
  });

  it('re-evaluating the same cron slot from a stale snapshot does not apply its run twice', async () => {
    const first = await tick('2026-03-01T03:00:10.000Z');
    const firstBody = await first.json();
    const fired = firstBody.data.created as Array<{ id: string; idempotencyKey: string }>;
    expect(fired.map((run) => run.id)).toContain(`srun-sched-nightly-auth-${Date.parse('2026-03-01T03:00:00.000Z')}`);

    // Instance B never saw A's state (or A restarted): same slot, same store.
    resetSchedulerState();
    const second = await tick('2026-03-01T03:00:40.000Z');
    expect(second.status).toBe(200);
    const secondBody = await second.json();

    expect(secondBody.data.created).toEqual([]);
    expect(secondBody.data.duplicates.map((run: { idempotencyKey: string }) => run.idempotencyKey)).toEqual(
      fired.map((run) => run.idempotencyKey),
    );
    const applied = getSchedulerState().history.filter((run) => run.scheduleId !== 'system');
    expect(applied).toEqual([]);
    expect(getSchedulerState().ledger['sched-nightly-auth'] ?? []).toEqual([]);
  });

  it('concurrent ticks for the same slot apply each scheduled run exactly once', async () => {
    const responses = await Promise.all([
      tick('2026-03-01T03:00:05.000Z'),
      tick('2026-03-01T03:00:06.000Z'),
      tick('2026-03-01T03:00:07.000Z'),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(2);
    const runs = getSchedulerState().history.filter((run) => run.scheduleId === 'sched-nightly-auth');
    expect(runs).toHaveLength(1);
  });
});

describe('CronLock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('acquires and releases lock', async () => {
    const lock = createInMemoryCronLock();

    const acquired1 = await lock.acquire('test-lock');
    expect(acquired1).toBe(true);

    const acquired2 = await lock.acquire('test-lock');
    expect(acquired2).toBe(false);

    await lock.release('test-lock');

    const acquired3 = await lock.acquire('test-lock');
    expect(acquired3).toBe(true);
  });

  it('lock expires after TTLI', async () => {
    const lock = createInMemoryCronLock();

    await lock.acquire('test-lock');
    expect(await lock.isLocked('test-lock')).toBe(true);

    // Advance time past TTH
    vi.advanceTimersByTime(61_000);

    expect(await lock.isLocked('test-lock')).toBe(false);
    const acquired = await lock.acquire('test-lock');
    expect(acquired).toBe(true);
  });

  it('different locks are independent', async () => {
    const lock = createInMemoryCronLock();

    await lock.acquire('lock-1');
    expect(await lock.isLocked('lock-1')).toBe(true);
    expect(await lock.isLocked('lock-2')).toBe(false);

    await lock.acquire('lock-2');
    expect(await lock.isLocked('lock-2')).toBe(true);
  });
});
