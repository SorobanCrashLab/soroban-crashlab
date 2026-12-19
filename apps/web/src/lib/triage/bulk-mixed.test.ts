import { describe, expect, it } from 'vitest';
import { applyBulkTriage, type BulkTriageRequest, type BulkTriageResult } from './bulk';
import type { TriageItemState } from './types';

const NOW = '2026-05-05T12:00:00.000Z';

const item = (id: string, o: Partial<TriageItemState> = {}): TriageItemState => ({
  id, orgId: 'default', signature: `sig:${id}`, failureClass: 'auth', severity: 'high',
  occurrences: 10, status: 'new', priority: 'p1', version: 1,
  updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'seed', ...o,
});

const req = (o: Partial<BulkTriageRequest>): BulkTriageRequest => ({ ids: [], actor: 'dana', now: NOW, ...o });

/**
 * Harness: runs a bulk job in fixed-size chunks so a cancel token can stop the
 * queue between chunks. Items listed in `poison` are replaced by a foreign-org
 * copy for the first attempt, which makes exactly those items fail.
 */
function runJob(
  items: TriageItemState[],
  ids: string[],
  opts: { chunk: number; cancelAfterChunk?: number; status?: 'triaged' },
) {
  let state = items;
  const results: BulkTriageResult[] = [];
  const processed: string[] = [];
  let cancelled = false;
  for (let i = 0, c = 0; i < ids.length; i += opts.chunk, c++) {
    if (opts.cancelAfterChunk !== undefined && c >= opts.cancelAfterChunk) { cancelled = true; break; }
    const slice = ids.slice(i, i + opts.chunk);
    const r = applyBulkTriage(state, req({ ids: slice, status: opts.status ?? 'triaged' }));
    state = r.items;
    results.push(r);
    processed.push(...slice);
  }
  return { state, results, processed, cancelled };
}

describe('mixed-outcome bulk operations', () => {
  const items = [
    item('a'), item('b', { status: 'resolved' }), item('c'),
    item('d', { orgId: 'other' }), item('e'), item('f', { status: 'triaged' }),
  ];
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'ghost'];

  it('per-item summary lists every failure with its reason and counts reconcile', () => {
    const r = applyBulkTriage(items, req({ ids, orgId: 'default', status: 'triaged' }));
    expect(r.updated.map((x) => x.id)).toEqual(['a', 'c', 'e']);
    expect(r.unchanged.map((x) => x.id)).toEqual(['f']);
    expect(Object.fromEntries(r.failed.map((f) => [f.id, f.code]))).toEqual({
      b: 'invalid-transition', d: 'forbidden', ghost: 'not-found',
    });
    const { requested, updated, unchanged, failed } = r.progress;
    expect(updated + unchanged + failed).toBe(requested);
    expect(requested).toBe(ids.length);
    // Audit exists only for items that actually changed.
    expect(r.audit.map((x) => x.itemId)).toEqual(['a', 'c', 'e']);
  });

  it('failed items are left untouched in the returned collection', () => {
    const r = applyBulkTriage(items, req({ ids, orgId: 'default', status: 'triaged' }));
    for (const id of ['b', 'd']) {
      expect(r.items.find((x) => x.id === id)).toEqual(items.find((x) => x.id === id));
    }
  });

  it('cancellation stops the queue: later chunks are never applied', () => {
    const run = runJob([item('a'), item('b'), item('c'), item('d'), item('e')], ['a', 'b', 'c', 'd', 'e'], {
      chunk: 2, cancelAfterChunk: 1,
    });
    expect(run.cancelled).toBe(true);
    expect(run.processed).toEqual(['a', 'b']);
    expect(run.state.filter((x) => x.status === 'triaged').map((x) => x.id)).toEqual(['a', 'b']);
    expect(run.state.filter((x) => x.status === 'new').map((x) => x.id)).toEqual(['c', 'd', 'e']);
  });

  it('cancelling before the first chunk changes nothing', () => {
    const base = [item('a'), item('b')];
    const run = runJob(base, ['a', 'b'], { chunk: 1, cancelAfterChunk: 0 });
    expect(run.processed).toEqual([]);
    expect(run.state).toEqual(base);
  });

  it('retry is safe: re-running the whole batch never duplicates effects or audit', () => {
    const first = applyBulkTriage(items, req({ ids, orgId: 'default', status: 'triaged' }));
    const retry = applyBulkTriage(first.items, req({ ids, orgId: 'default', status: 'triaged' }));
    expect(retry.updated).toEqual([]);
    expect(retry.audit).toEqual([]);
    expect(retry.unchanged.map((x) => x.id).sort()).toEqual(['a', 'c', 'e', 'f']);
    // Same persistent failures are reported again, not hidden.
    expect(retry.failed.map((x) => x.id).sort()).toEqual(['b', 'd', 'ghost']);
    // Versions did not advance a second time.
    for (const id of ['a', 'c', 'e']) {
      expect(retry.items.find((x) => x.id === id)?.version).toBe(first.items.find((x) => x.id === id)?.version);
    }
  });

  it('retry-failed-only converges once the cause is fixed', () => {
    const first = applyBulkTriage(items, req({ ids, orgId: 'default', status: 'triaged' }));
    const failedIds = first.failed.map((f) => f.id);
    // Fix: the foreign item moves into the org and the resolved item is reopened.
    const fixed = first.items.map((x) => (x.id === 'd' ? { ...x, orgId: 'default' } : x.id === 'b' ? { ...x, status: 'new' as const } : x));
    const retry = applyBulkTriage(fixed, req({ ids: failedIds, orgId: 'default', status: 'triaged' }));
    expect(retry.updated.map((x) => x.id).sort()).toEqual(['b', 'd']);
    expect(retry.failed.map((x) => x.id)).toEqual(['ghost']);
  });

  it('a stale expected version fails only that item', () => {
    const r = applyBulkTriage(
      [item('a', { version: 3 }), item('c')],
      req({ ids: ['a', 'c'], status: 'triaged', expectedVersions: { a: 2, c: 1 } }),
    );
    expect(r.updated.map((x) => x.id)).toEqual(['c']);
    expect(r.failed).toMatchObject([{ id: 'a', code: 'version-conflict' }]);
  });
});
