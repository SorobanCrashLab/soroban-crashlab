import { afterEach, describe, expect, it, vi } from 'vitest';
import { InflightRegistry } from './inflight-registry';

afterEach(() => vi.useRealTimers());

describe('InflightRegistry', () => {
  it('runs one storage call for concurrent duplicates', async () => {
    const reg = new InflightRegistry();
    let calls = 0;
    let release!: (v: string) => void;
    const work = () => { calls++; return new Promise<string>((r) => { release = r; }); };
    const all = Promise.all(Array.from({ length: 20 }, () => reg.run('k', work)));
    release('v');
    expect(await all).toEqual(Array(20).fill('v'));
    expect(calls).toBe(1);
  });

  it('does not serve stale results after settlement', async () => {
    const reg = new InflightRegistry();
    let n = 0;
    const work = async () => ++n;
    expect(await reg.run('k', work)).toBe(1);
    expect(await reg.run('k', work)).toBe(2);
    expect(reg.size).toBe(0);
  });

  it('distinct keys do not coalesce', async () => {
    const reg = new InflightRegistry();
    let n = 0;
    await Promise.all([reg.run('a', async () => ++n), reg.run('b', async () => ++n)]);
    expect(n).toBe(2);
  });

  it('shares rejection, then allows retry', async () => {
    const reg = new InflightRegistry();
    let n = 0;
    const work = async () => { if (++n === 1) throw new Error('boom'); return 'ok'; };
    const results = await Promise.allSettled([reg.run('k', work), reg.run('k', work)]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(n).toBe(1);
    expect(await reg.run('k', work)).toBe('ok');
  });

  it('cleans up a hung entry on timeout so new callers start fresh', async () => {
    vi.useFakeTimers();
    const reg = new InflightRegistry(1000);
    const hung = reg.run('k', () => new Promise<string>(() => {}));
    void hung;
    expect(reg.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1001);
    expect(reg.size).toBe(0);
    expect(await reg.run('k', async () => 'fresh')).toBe('fresh');
  });
});
