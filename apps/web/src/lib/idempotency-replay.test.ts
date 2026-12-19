import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.useRealTimers());
import { NextResponse } from 'next/server';
import { withRequiredIdempotency } from './idempotency-replay';
import { InMemoryIdempotencyStore } from './storage/idempotency-store';

const req = (key: string | null, body: unknown = { n: 1 }) =>
  new Request('http://x/api/things', {
    method: 'POST', body: JSON.stringify(body),
    headers: key ? { 'Idempotency-Key': key } : {},
  });

describe('withRequiredIdempotency', () => {
  it('rejects a missing key', async () => {
    const res = await withRequiredIdempotency(req(null), 's', async () => NextResponse.json({}), { store: new InMemoryIdempotencyStore() });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('retries do not duplicate and the original response is replayed', async () => {
    const store = new InMemoryIdempotencyStore();
    let created = 0;
    const handler = async () => NextResponse.json({ data: { id: ++created } }, { status: 201 });
    const a = await withRequiredIdempotency(req('k1'), 's', handler, { store });
    const b = await withRequiredIdempotency(req('k1'), 's', handler, { store });
    expect(created).toBe(1);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(await b.json()).toEqual({ data: { id: 1 } });
    expect(b.headers.get('Idempotent-Replayed')).toBe('true');
  });

  it('concurrent duplicates execute once', async () => {
    const store = new InMemoryIdempotencyStore();
    let created = 0;
    const handler = async () => { await new Promise((r) => setTimeout(r, 10)); return NextResponse.json({ id: ++created }, { status: 201 }); };
    const rs = await Promise.all([1, 2, 3].map(() => withRequiredIdempotency(req('kc'), 's', handler, { store })));
    expect(created).toBe(1);
    expect(await Promise.all(rs.map((r) => r.json()))).toEqual([{ id: 1 }, { id: 1 }, { id: 1 }]);
  });

  it('same key with different payload is rejected', async () => {
    const store = new InMemoryIdempotencyStore();
    const handler = async () => NextResponse.json({ ok: 1 }, { status: 201 });
    await withRequiredIdempotency(req('k2', { a: 1 }), 's', handler, { store });
    const res = await withRequiredIdempotency(req('k2', { a: 2 }), 's', handler, { store });
    expect(res.status).toBe(422);
  });

  it('keys expire and can be reused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const store = new InMemoryIdempotencyStore();
    let created = 0;
    const handler = async () => NextResponse.json({ id: ++created }, { status: 201 });
    await withRequiredIdempotency(req('k3'), 's', handler, { store, ttlSeconds: 60 });
    vi.setSystemTime(new Date('2026-01-01T00:02:00Z'));
    const res = await withRequiredIdempotency(req('k3'), 's', handler, { store, ttlSeconds: 60 });
    expect(created).toBe(2);
    expect(await res.json()).toEqual({ id: 2 });
  });

  it('failures are not stored, so retry re-executes', async () => {
    const store = new InMemoryIdempotencyStore();
    let n = 0;
    const handler = async () => (++n === 1 ? NextResponse.json({ error: 'x' }, { status: 500 }) : NextResponse.json({ ok: 1 }, { status: 201 }));
    await withRequiredIdempotency(req('k4'), 's', handler, { store });
    const res = await withRequiredIdempotency(req('k4'), 's', handler, { store });
    expect(res.status).toBe(201);
  });
});
