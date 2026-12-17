import { describe, it, expect } from 'vitest';
import {
  DecisionAuditLog,
  buildDecisionRecord,
  DEFAULT_DECISION_TTL_MS,
} from './DecisionAuditLog';

function tmpDir(name: string): string {
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const fs = require('node:fs') as typeof import('node:fs');
  const dir = path.join(os.tmpdir(), `crashlab-quarantine-audit-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const baseInput = {
  entryId: 'entry-1',
  actorId: 'user-1',
  actorName: 'Ada',
  reason: 'signature failure',
};

describe('quarantine decision audit records (#2522)', () => {
  it('assigns sequential sequence numbers on append', async () => {
    const log = new DecisionAuditLog(tmpDir('seq'));
    const first = await log.recordDecision({ ...baseInput, action: 'quarantine' });
    const second = await log.recordDecision({ ...baseInput, action: 'approve', entryId: 'entry-2' });

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(log.getRecords()).toHaveLength(2);
  });

  it('rejects decisions without an actor id or name', async () => {
    const log = new DecisionAuditLog(tmpDir('actor'));
    await log.recordDecision({ ...baseInput, action: 'quarantine' });

    await expect(
      log.recordDecision({ ...baseInput, action: 'approve', actorId: '' }),
    ).rejects.toThrow(/actor id/i);
    await expect(
      log.recordDecision({ ...baseInput, action: 'approve', actorName: '' }),
    ).rejects.toThrow(/actor name/i);
  });

  it('rejects decisions without a reason', async () => {
    const log = new DecisionAuditLog(tmpDir('reason'));
    await expect(
      log.recordDecision({ ...baseInput, action: 'approve', reason: '   ' }),
    ).rejects.toThrow(/non-empty reason/i);
  });

  it('records expiry from the configurable ttl', () => {
    const now = new Date('2026-12-17T10:00:00.000Z');
    const record = buildDecisionRecord(
      { ...baseInput, action: 'approve', ttlMs: 60_000, now },
      7,
    );

    expect(record.decidedAt).toBe(now.toISOString());
    expect(record.expiresAt).toBe(new Date(now.getTime() + 60_000).toISOString());
    expect(record.id).toBe('qd-7');
  });

  it('applies the 24h default ttl when none is given', () => {
    const now = new Date('2026-12-17T10:00:00.000Z');
    const record = buildDecisionRecord({ ...baseInput, action: 'approve', now }, 1);
    expect(record.expiresAt).toBe(new Date(now.getTime() + DEFAULT_DECISION_TTL_MS).toISOString());
  });

  it('requires a distinct approver and releaser', async () => {
    const dir = tmpDir('two-person');
    const log = new DecisionAuditLog(dir);
    await log.recordDecision({ ...baseInput, action: 'approve' });

    const sameActor = log.authorizeRelease('entry-1', 'user-1');
    expect(sameActor.authorized).toBe(false);
    expect(sameActor.reason).toBe('same-actor');

    const otherActor = log.authorizeRelease('entry-1', 'user-2');
    expect(otherActor.authorized).toBe(true);
  });

  it('refuses release with no recorded approval', async () => {
    const log = new DecisionAuditLog(tmpDir('missing'));
    const result = log.authorizeRelease('entry-unknown', 'user-2');
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe('missing-approval');
  });

  it('refuses release once the approval has expired', async () => {
    const log = new DecisionAuditLog(tmpDir('expiry'));
    const now = new Date('2026-12-17T10:00:00.000Z');
    await log.recordDecision({
      ...baseInput,
      action: 'approve',
      ttlMs: 60_000,
      now,
    });

    const fresh = log.authorizeRelease('entry-1', 'user-2', new Date(now.getTime() + 30_000));
    expect(fresh.authorized).toBe(true);

    const later = log.authorizeRelease('entry-1', 'user-2', new Date(now.getTime() + 120_000));
    expect(later.authorized).toBe(false);
    expect(later.reason).toBe('missing-approval');
  });

  it('refuses release after a terminal reject or delete decision', async () => {
    const log = new DecisionAuditLog(tmpDir('terminal'));
    const now = new Date('2026-12-17T10:00:00.000Z');
    await log.recordDecision({ ...baseInput, action: 'approve', now });
    await log.recordDecision({
      ...baseInput,
      action: 'reject',
      actorId: 'user-3',
      actorName: 'Cal',
      reason: 'not safe',
      now: new Date(now.getTime() + 1000),
    });

    const result = log.authorizeRelease('entry-1', 'user-2');
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe('missing-approval');
  });

  it('scopes history per entry', async () => {
    const log = new DecisionAuditLog(tmpDir('scope'));
    await log.recordDecision({ ...baseInput, action: 'quarantine' });
    await log.recordDecision({ ...baseInput, action: 'approve', entryId: 'entry-2' });

    expect(log.getRecordsForEntry('entry-1')).toHaveLength(1);
    expect(log.getRecordsForEntry('entry-2')).toHaveLength(1);
  });

  it('reloads previously written history as immutable on re-initialisation', async () => {
    const dir = tmpDir('persist');
    const first = new DecisionAuditLog(dir);
    await first.recordDecision({ ...baseInput, action: 'quarantine' });
    const originalRecords = first.getRecords();

    const second = new DecisionAuditLog(dir);
    await second.initialize();
    const reloaded = second.getRecords();

    expect(reloaded).toEqual(originalRecords);
    expect(second.getRecordsForEntry('entry-1')[0].reason).toBe('signature failure');

    const appended = await second.recordDecision({ ...baseInput, action: 'approve' });
    expect(second.getRecords()).toHaveLength(originalRecords.length + 1);
    expect(appended.seq).toBe(originalRecords.length + 1);
  });
});
