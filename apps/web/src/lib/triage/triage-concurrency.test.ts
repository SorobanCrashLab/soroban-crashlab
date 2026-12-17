/**
 * Concurrent triage conflict suite (#2616).
 *
 * Two maintainers mutate overlapping items concurrently. The assertions cover
 * the three acceptance criteria:
 *   - No silent overwrite: a write raced by a newer version is refused with
 *     `version-conflict`, never applied.
 *   - Conflict surfaced: the refusal appears in `failed` with a message that
 *     names both versions.
 *   - Both audited: the audit log contains entries attributable to each
 *     actor — the winner for the applied change, the loser for the refused
 *     one — and the chain stays verifiable afterwards.
 */

import { describe, expect, it } from 'vitest';
import { AuditLog } from '@/lib/audit/audit-log';
import { applyBulkTriage, parseBulkTriageRequest, type BulkTriageRequest } from './bulk';
import { recordTriageAudit } from './audit';
import { TriageStore, sortQueue } from './store';
import { InMemoryRecordDriver } from '@/lib/storage/record-driver';
import type { TriageItemState } from './types';

const NOW = '2026-07-07T09:00:00.000Z';
const LATER = '2026-07-07T09:00:05.000Z';

function item(id: string, overrides: Partial<TriageItemState> = {}): TriageItemState {
  return {
    id,
    orgId: 'default',
    signature: `sig:${id}`,
    failureClass: 'auth',
    severity: 'high',
    occurrences: 10,
    status: 'new',
    priority: 'p1',
    version: 1,
    updatedAt: NOW,
    updatedBy: 'seed',
    ...overrides,
  };
}

function request(overrides: Partial<BulkTriageRequest> = {}): BulkTriageRequest {
  return {
    ids: ['a'],
    actor: 'maintainer-a',
    now: NOW,
    ...overrides,
  };
}

describe('concurrent triage mutations: no silent overwrite', () => {
  it('refuses a write whose expected version has been superseded', () => {
    const stored = item('a'); // version 1
    const staleRead = { a: 1 };

    // Maintainer B moved the row to version 2 first.
    const winner = applyBulkTriage(
      [stored],
      request({ ids: ['a'], actor: 'maintainer-b', status: 'triaged', now: LATER }),
    );
    expect(winner.updated[0]?.version).toBe(2);

    // Maintainer A commits against its stale read (expected version 1).
    const loser = applyBulkTriage(
      [winner.items.find((row) => row.id === 'a')!],
      request({
        ids: ['a'],
        actor: 'maintainer-a',
        status: 'resolved',
        expectedVersions: staleRead,
        now: LATER,
      }),
    );

    // The overwrite is refused, not applied…
    expect(loser.updated).toEqual([]);
    expect(loser.failed).toHaveLength(1);
    expect(loser.failed[0]).toMatchObject({ id: 'a', code: 'version-conflict' });
    // …with a message that names both versions.
    expect(loser.failed[0].message).toMatch(/expected version 1, stored 2/);

    // And the stored row still reflects only the winner's change.
    const row = loser.items.find((candidate) => candidate.id === 'a');
    expect(row?.status).toBe('triaged');
    expect(row?.version).toBe(2);
  });

  it('applies the write when the expected version still matches', () => {
    const stored = item('a');
    const result = applyBulkTriage(
      [stored],
      request({ ids: ['a'], status: 'triaged', expectedVersions: { a: 1 } }),
    );
    expect(result.updated[0]?.status).toBe('triaged');
    expect(result.failed).toEqual([]);
  });

  it('mixes conflicted and fresh ids in one batch, reporting each outcome', () => {
    const rows = [item('stale', { version: 3 }), item('fresh', { version: 1 }), item('missing', { version: 1 })];
    const result = applyBulkTriage(
      rows,
      request({
        ids: ['stale', 'fresh', 'missing'],
        status: 'triaged',
        expectedVersions: { stale: 1, fresh: 1, missing: 1 },
      }),
    );

    expect(result.updated.map((row) => row.id)).toEqual(['fresh']);
    const codes = result.failed.map((row) => [row.id, row.code] as const);
    expect(codes).toContainEqual(['stale', 'version-conflict']);
    expect(codes).toContainEqual(['missing', 'not-found']);
    expect(result.progress).toMatchObject({ requested: 3, updated: 1, failed: 2 });
  });

  it('reports both outcomes when the two actors race symmetrically over two rows', () => {
    // Each maintainer holds a stale expectation of the other's row.
    const rows = [item('a', { version: 1 }), item('b', { version: 1 })];

    const first = applyBulkTriage(
      rows,
      request({ ids: ['a', 'b'], actor: 'maintainer-a', status: 'triaged' }),
    );

    const second = applyBulkTriage(
      first.items,
      request({
        ids: ['a', 'b'],
        actor: 'maintainer-b',
        priority: 'p0',
        expectedVersions: { a: 1, b: 1 },
      }),
    );

    // B is refused everywhere it raced; nothing it asked for was applied.
    expect(second.updated).toEqual([]);
    expect(second.failed.map((row) => row.id).sort()).toEqual(['a', 'b']);
    expect(second.failed.every((row) => row.code === 'version-conflict')).toBe(true);

    // A's statuses remain the persisted truth.
    for (const row of second.items) {
      expect(row.status).toBe('triaged');
      expect(row.priority).toBe('p1');
    }
  });
});

describe('concurrent triage mutations: conflicts are surfaced and audited for both actors', () => {
  function runRace() {
    const log = new AuditLog({ now: () => new Date(NOW) });

    const stored = item('a');
    const winnerResult = applyBulkTriage(
      [stored],
      request({ ids: ['a'], actor: 'maintainer-b', status: 'triaged', now: LATER }),
    );
    const loserResult = applyBulkTriage(
      winnerResult.items,
      request({
        ids: ['a'],
        actor: 'maintainer-a',
        status: 'resolved',
        expectedVersions: { a: 1 },
        now: LATER,
      }),
    );

    // The caller persists the accepted write and records audit for both the
    // accepted change and the refused overwrite, in order.
    recordTriageAudit(winnerResult.audit, log);
    recordTriageAudit(loserResult.audit, log);

    return { log, loserResult };
  }

  it('emits an audit record for the refused overwrite naming the losing actor', () => {
    const { log, loserResult } = runRace();

    expect(loserResult.audit).toHaveLength(1);
    expect(loserResult.audit[0]).toMatchObject({
      action: 'triage.conflict',
      itemId: 'a',
      actor: 'maintainer-a',
      orgId: 'default',
    });

    const entries = log.list();
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => [entry.action, entry.actor])).toEqual([
      ['triage.status', 'maintainer-b'],
      ['triage.conflict', 'maintainer-a'],
    ]);
    // Both actors are attributable and the chain survived the race.
    expect(log.verify().status).toBe('intact');
  });

  it('records both maintainers when they win different rows in overlapping batches', () => {
    const log = new AuditLog({ now: () => new Date(NOW) });

    const rows = [item('a'), item('b')];
    const fromA = applyBulkTriage(
      rows,
      request({ ids: ['a'], actor: 'maintainer-a', assignee: 'maintainer-a', now: LATER }),
    );
    const fromB = applyBulkTriage(
      fromA.items,
      request({
        ids: ['b', 'a'],
        actor: 'maintainer-b',
        priority: 'p0',
        expectedVersions: { b: 1, a: 1 },
        now: LATER,
      }),
    );

    recordTriageAudit(fromA.audit, log);
    recordTriageAudit(fromB.audit, log);

    // B won row b and lost row a: both outcomes exist and both actors appear.
    expect(fromB.updated.map((row) => row.id)).toEqual(['b']);
    expect(fromB.failed[0]).toMatchObject({ id: 'a', code: 'version-conflict' });

    const actors = log.list().map((entry) => entry.actor).sort();
    expect(actors).toEqual(['maintainer-a', 'maintainer-b']);
    expect(log.verify().status).toBe('intact');
  });

  it('keeps the log verifiable after many interleaved refusals', () => {
    const log = new AuditLog({ now: () => new Date(NOW) });

    let rows = [item('a'), item('b'), item('c')];
    for (let round = 0; round < 25; round += 1) {
      const actor = round % 2 === 0 ? 'maintainer-a' : 'maintainer-b';
      // Every round races a stale expectation of every row.
      const result = applyBulkTriage(
        rows,
        request({
          ids: ['a', 'b', 'c'],
          actor,
          priority: 'p0',
          expectedVersions: { a: 1, b: 1, c: 1 },
          now: LATER,
        }),
      );
      recordTriageAudit(result.audit, log);
      rows = result.items;
    }

    // The first round moved the rows; every later round was refused.
    expect(log.list().every((entry) => ['maintainer-a', 'maintainer-b'].includes(entry.actor))).toBe(true);
    expect(log.verify().status).toBe('intact');
  });
});

describe('version-conflict guard: parsing and store integration', () => {
  it('validates expectedVersions shape at the parse boundary', () => {
    expect(
      parseBulkTriageRequest({
        ids: ['a'],
        actor: 'dana',
        status: 'triaged',
        expectedVersions: { a: 1 },
      }),
    ).toMatchObject({ ok: true });

    for (const hostile of [
      { a: 0 },
      { a: -1 },
      { a: 1.5 },
      { a: 'one' },
      null,
      [],
      'nope',
      { a: Number.NaN },
      { a: Infinity },
    ]) {
      const parsed = parseBulkTriageRequest({
        ids: ['a'],
        actor: 'dana',
        status: 'triaged',
        expectedVersions: hostile,
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.message).toMatch(/expectedVersions/);
    }
  });

  it('surfaces conflicts through the durable store apply path', async () => {
    const driver = new InMemoryRecordDriver();
    const store = new TriageStore(driver);

    await store.save([item('a', { version: 1 })]);

    const winner = await store.apply(
      request({ ids: ['a'], actor: 'maintainer-b', status: 'triaged', now: LATER }),
    );
    expect(winner.updated[0]?.version).toBe(2);

    const loser = await store.apply(
      request({
        ids: ['a'],
        actor: 'maintainer-a',
        status: 'resolved',
        expectedVersions: { a: 1 },
        now: LATER,
      }),
    );

    // The refusal reached the caller, the persisted row kept the winner's
    // status, and the loser's audit record is available for the sink.
    expect(loser.failed[0]).toMatchObject({ id: 'a', code: 'version-conflict' });
    expect(loser.audit[0]).toMatchObject({ action: 'triage.conflict', actor: 'maintainer-a' });

    const persisted = await store.get('a');
    expect(persisted?.status).toBe('triaged');
    expect(persisted?.version).toBe(2);
  });

  it('sorts priority-first so queue order survives concurrent reshuffles', () => {
    const sorted = sortQueue([
      item('c', { priority: 'p2', occurrences: 1 }),
      item('a', { priority: 'p0', occurrences: 1 }),
      item('b', { priority: 'p1', occurrences: 9 }),
    ]);
    expect(sorted.map((row) => row.id)).toEqual(['a', 'b', 'c']);
  });
});
