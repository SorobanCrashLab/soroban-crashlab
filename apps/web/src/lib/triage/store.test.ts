import { describe, expect, it } from 'vitest';
import { InMemoryRecordDriver } from '@/lib/storage/record-driver';
import { TriageStore } from './store';
import type { TriageItemState } from './types';

const item: TriageItemState = {
  id: 'finding-1',
  orgId: 'default',
  signature: 'sig-1',
  failureClass: 'trap',
  severity: 'high',
  occurrences: 1,
  status: 'new',
  priority: 'p2',
  version: 3,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('TriageStore.updateVersioned', () => {
  it('rejects stale versions and only lets one concurrent update win', async () => {
    const store = new TriageStore(new InMemoryRecordDriver());
    await store.save([item]);

    const results = await Promise.all([
      store.updateVersioned({ id: item.id, expectedVersion: 3, status: 'triaged', actor: 'ana' }),
      store.updateVersioned({ id: item.id, expectedVersion: 3, priority: 'p1', actor: 'sam' }),
    ]);

    expect(results.filter((result) => result.kind === 'updated')).toHaveLength(1);
    expect(results.filter((result) => result.kind === 'conflict')).toHaveLength(1);
    expect((await store.get(item.id))?.version).toBe(4);
  });

  it('returns the latest item when the submitted version is stale', async () => {
    const store = new TriageStore(new InMemoryRecordDriver());
    await store.save([item]);
    await store.updateVersioned({ id: item.id, expectedVersion: 3, priority: 'p1', actor: 'ana' });

    expect(await store.updateVersioned({
      id: item.id,
      expectedVersion: 3,
      status: 'triaged',
      actor: 'sam',
    })).toMatchObject({
      kind: 'conflict',
      current: { version: 4, priority: 'p1' },
    });
  });
});
