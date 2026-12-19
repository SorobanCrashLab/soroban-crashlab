import { describe, expect, it } from 'vitest';
import { buildStateDiffEntry, buildStateDiffModel } from './model';

describe('state diff actor and authorization', () => {
  it('shows actor metadata for a change', () => {
    const entry = buildStateDiffEntry(
      {
        type: 'contract_data_updated',
        contractId: 'CABC',
        key: '61646d696e', // "admin"
        before: '00',
        after: '01',
        actor: 'GACTOR',
        authorized: true,
        authorizationRef: 'invoker-auth',
      },
      0,
    );

    expect(entry.actor.principal).toBe('GACTOR');
    expect(entry.actor.authorized).toBe(true);
    expect(entry.actor.authorizationRef).toBe('invoker-auth');
    expect(entry.unauthorized).toBe(false);
  });

  it('flags unauthorized changes', () => {
    const model = buildStateDiffModel([
      {
        type: 'contract_data_updated',
        contractId: 'CABC',
        key: '636f756e74', // "count"
        before: '00',
        after: '01',
        actor: 'GATTACKER',
        authorized: false,
        authorizationReason: 'missing required signature',
      },
    ]);

    expect(model.summary.unauthorized).toBe(1);
    expect(model.groups[0].entries[0].unauthorized).toBe(true);
    expect(model.groups[0].entries[0].actor.reason).toBe('missing required signature');
  });

  it('preserves full history in original order', () => {
    const model = buildStateDiffModel([
      { type: 'contract_data_created', contractId: 'C1', key: '61', after: '01', actor: 'GA', authorized: true },
      { type: 'contract_data_updated', contractId: 'C1', key: '61', before: '01', after: '02', actor: 'GB', authorized: false },
      { type: 'contract_data_deleted', contractId: 'C2', key: '62', before: '01', actor: 'GA', authorized: true },
    ]);

    expect(model.history).toHaveLength(3);
    expect(model.history.map((e) => e.changeType)).toEqual(['added', 'modified', 'removed']);
    expect(model.history.map((e) => e.actor.principal)).toEqual(['GA', 'GB', 'GA']);
    expect(model.summary.total).toBe(3);
  });

  it('flags mutating changes with missing actor metadata', () => {
    const entry = buildStateDiffEntry(
      { type: 'contract_data_updated', contractId: 'CABC', key: '61', before: '00', after: '01' },
      0,
    );

    expect(entry.actor.principal).toBe('unknown');
    expect(entry.unauthorized).toBe(true);
    expect(entry.actor.reason).toContain('missing actor');
  });
});
