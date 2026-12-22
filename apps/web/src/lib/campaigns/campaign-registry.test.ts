import { beforeEach, describe, expect, it } from 'vitest';
import { getAuditLog, resetAuditLog } from '@/lib/audit';
import {
  buildCampaignTimelineFor,
  CAMPAIGN_STATUSES as REGISTRY_STATUSES,
  canTransitionCampaign,
  getCampaign,
  markCampaignStatus,
  recordCampaignFailure,
  recordCampaignMarker,
  recordCampaignSample,
  registerCampaign,
  resetCampaignRegistry,
  transitionCampaignStatus,
  type CampaignStatus,
} from './campaign-registry';

const START = '2026-10-19T00:00:00.000Z';
const CAMPAIGN_STATUSES = ['queued', 'running', 'paused', 'completed', 'cancelled', 'failed'] as const;
const ALLOWED_TRANSITIONS = new Set([
  'queued->running',
  'queued->cancelled',
  'queued->failed',
  'running->paused',
  'running->completed',
  'running->cancelled',
  'running->failed',
  'paused->running',
  'paused->cancelled',
  'paused->failed',
]);

beforeEach(() => resetCampaignRegistry());

describe('campaign registry', () => {
  it('registers a campaign with a start marker', () => {
    const record = registerCampaign({
      id: 'campaign-1',
      name: 'Nightly sweep',
      createdAt: START,
      target: { seeds: 1_000, workers: 4 },
    });

    expect(record).not.toBeNull();
    expect(getCampaign('campaign-1')?.name).toBe('Nightly sweep');
    expect(record?.markers).toHaveLength(1);
    expect(record?.markers[0]).toMatchObject({
      kind: 'campaign_start',
      at: START,
      label: 'Campaign started',
    });
  });

  it('rejects blank ids and refreshes metadata without losing samples', () => {
    expect(registerCampaign({ id: '   ' })).toBeNull();

    registerCampaign({ id: 'campaign-2', createdAt: START });
    recordCampaignSample('campaign-2', { at: START, seeds: 10, failures: 0 });
    const updated = registerCampaign({ id: 'campaign-2', status: 'running', name: 'Renamed' });

    expect(updated?.status).toBe('running');
    expect(updated?.name).toBe('Renamed');
    expect(updated?.samples).toHaveLength(1);
    expect(updated?.markers).toHaveLength(1);
  });

  it('ignores samples, markers and failures for unknown campaigns', () => {
    expect(recordCampaignSample('missing', { at: START, seeds: 1, failures: 0 })).toBeNull();
    expect(recordCampaignMarker('missing', { kind: 'checkpoint', at: START, label: 'x' })).toBeNull();
    expect(
      recordCampaignFailure('missing', { at: START, signature: 'SIG' }),
    ).toBeNull();
    expect(buildCampaignTimelineFor('missing')).toBeNull();
  });

  it('turns sample signatures into failure points and deduplicates them', () => {
    registerCampaign({ id: 'campaign-3', createdAt: START });
    recordCampaignSample('campaign-3', {
      at: START,
      seeds: 20,
      failures: 2,
      signatures: ['SIG-A', 'SIG-A', 'SIG-B'],
    });
    recordCampaignSample('campaign-3', {
      at: START,
      seeds: 5,
      failures: 0,
      signatures: ['SIG-A', 'SIG-B'],
    });

    const record = getCampaign('campaign-3');
    expect(record?.failures.map((failure) => failure.signature)).toEqual(['SIG-A', 'SIG-B']);
    expect(record?.lastSampleAt).toBe(START);
  });

  it('keeps explicit crash points (run ids and severities) for click-through', () => {
    registerCampaign({ id: 'campaign-4', createdAt: START });
    recordCampaignSample('campaign-4', {
      at: START,
      seeds: 50,
      failures: 1,
      crashes: [{ id: 'crash-1', signature: 'SIGSEGV', runId: 'run-9', severity: 'high' }],
    });

    expect(getCampaign('campaign-4')?.failures).toEqual([
      { id: 'crash-1', at: START, signature: 'SIGSEGV', runId: 'run-9', severity: 'high' },
    ]);
  });

  it('de-duplicates markers by id and records lifecycle transitions', () => {
    registerCampaign({ id: 'campaign-5', createdAt: START });
    recordCampaignMarker('campaign-5', {
      id: 'cp-1',
      kind: 'checkpoint',
      at: '2026-10-19T00:10:00.000Z',
      label: 'Checkpoint 1',
    });
    recordCampaignMarker('campaign-5', {
      id: 'cp-1',
      kind: 'checkpoint',
      at: '2026-10-19T00:10:00.000Z',
      label: 'Duplicate',
    });
    markCampaignStatus('campaign-5', 'running', '2026-10-19T00:01:00.000Z');
    markCampaignStatus('campaign-5', 'paused', '2026-10-19T00:20:00.000Z');

    const record = getCampaign('campaign-5');
    // queued -> running is the start (already marked); it is not a resume (#2526).
    expect(record?.markers.map((marker) => marker.kind)).toEqual([
      'campaign_start',
      'checkpoint',
      'campaign_pause',
    ]);
    expect(record?.status).toBe('paused');
    expect(record?.startedAt).toBe('2026-10-19T00:01:00.000Z');

    markCampaignStatus('campaign-5', 'running', '2026-10-19T00:30:00.000Z');
    expect(getCampaign('campaign-5')?.markers.map((marker) => marker.kind)).toEqual([
      'campaign_start',
      'checkpoint',
      'campaign_pause',
      'campaign_resume',
    ]);
    expect(getCampaign('campaign-5')?.startedAt).toBe('2026-10-19T00:01:00.000Z');
  });

  it('audits every status pair and rejects transitions outside the state machine', () => {
    for (const from of CAMPAIGN_STATUSES) {
      for (const to of CAMPAIGN_STATUSES) {
        const id = `transition-${from}-${to}`;
        const at = '2026-10-19T00:30:00.000Z';
        registerCampaign({ id, status: from, createdAt: START });
        const record = markCampaignStatus(id, to, at);
        const transition = record?.statusTransitions.at(-1);
        const isSameStatus = from === to;
        const isAllowed = isSameStatus || ALLOWED_TRANSITIONS.has(`${from}->${to}`);

        expect(transition).toEqual({
          from,
          to,
          at,
          allowed: isAllowed,
          reasonCode: isSameStatus
            ? 'already_in_status'
            : isAllowed
              ? 'transition_applied'
              : ['completed', 'cancelled', 'failed'].includes(from)
                ? 'terminal_state'
                : 'transition_not_allowed',
        });
        expect(record?.status).toBe(isAllowed ? to : from);
      }
    }
  });

  it('does not let metadata refresh bypass transition validation', () => {
    registerCampaign({ id: 'terminal-refresh', status: 'completed', createdAt: START });

    const updated = registerCampaign({ id: 'terminal-refresh', status: 'running' });

    expect(updated?.status).toBe('completed');
    expect(updated?.statusTransitions.at(-1)).toMatchObject({
      from: 'completed',
      to: 'running',
      allowed: false,
      reasonCode: 'terminal_state',
    });
  });

  it('serves a downsampled series with campaign metadata', () => {
    registerCampaign({ id: 'campaign-6', name: 'Deep run', createdAt: START, status: 'running' });
    for (let minute = 0; minute < 120; minute += 1) {
      recordCampaignSample('campaign-6', {
        at: new Date(Date.parse(START) + minute * 60_000).toISOString(),
        seeds: 100,
        failures: minute === 45 ? 3 : 0,
        signatures: minute === 45 ? ['SIG-X'] : [],
      });
    }

    const series = buildCampaignTimelineFor('campaign-6', { buckets: 24 });
    expect(series?.campaign).toMatchObject({ id: 'campaign-6', name: 'Deep run', status: 'running' });
    expect(series?.bucketCount).toBe(24);
    expect(series?.downsampled).toBe(true);
    expect(series?.summary.seeds).toBe(12_000);
    expect(series?.summary.failures).toBe(3);
    expect(series?.failures).toHaveLength(1);
  });

  it('drops invalid timestamps instead of writing them to the store', () => {
    registerCampaign({ id: 'campaign-7', createdAt: START });
    recordCampaignSample('campaign-7', { at: 'yesterday', seeds: 1, failures: 0 });
    recordCampaignMarker('campaign-7', { kind: 'checkpoint', at: 'later', label: 'x' });

    expect(getCampaign('campaign-7')?.samples).toHaveLength(0);
    expect(getCampaign('campaign-7')?.markers).toHaveLength(1);
  });
});

describe('campaign state machine (#2526)', () => {
  const T = (minute: number) => new Date(Date.parse(START) + minute * 60_000).toISOString();

  beforeEach(() => {
    resetCampaignRegistry();
    resetAuditLog();
  });

  it('exposes one transition table that matches the documented state machine', () => {
    expect([...REGISTRY_STATUSES]).toEqual([...CAMPAIGN_STATUSES]);
    for (const from of CAMPAIGN_STATUSES) {
      for (const to of CAMPAIGN_STATUSES) {
        expect(canTransitionCampaign(from, to)).toBe(from === to || ALLOWED_TRANSITIONS.has(`${from}->${to}`));
      }
    }
  });

  it('reports an unknown campaign as not found', () => {
    expect(transitionCampaignStatus('missing', 'running')).toEqual({ ok: false, error: 'not_found' });
  });

  it('refuses to skip states and leaves the record exactly as it was', () => {
    registerCampaign({ id: 'c', createdAt: START });
    const before = structuredClone(getCampaign('c'));

    for (const skipped of ['completed', 'paused'] as const) {
      const result = transitionCampaignStatus('c', skipped, { at: T(1), actor: 'github:mallory', reason: 'skip ahead' });
      expect(result).toMatchObject({
        ok: false,
        error: 'illegal_transition',
        transition: { from: 'queued', to: skipped, allowed: false, reasonCode: 'transition_not_allowed', actor: 'github:mallory', reason: 'skip ahead' },
      });
    }

    const after = getCampaign('c')!;
    expect(after.status).toBe('queued');
    expect(after.startedAt).toBeUndefined();
    expect(after.finishedAt).toBeUndefined();
    expect(after.markers).toEqual(before!.markers);
    expect(after.statusTransitions).toHaveLength(2);
  });

  it('applies a legal path with consistent timestamps, markers and an attributed trail', () => {
    registerCampaign({ id: 'c', createdAt: START });
    const path: CampaignStatus[] = ['running', 'paused', 'running', 'completed'];
    path.forEach((status, index) => {
      const result = transitionCampaignStatus('c', status, { at: T(index + 1), actor: 'github:alice', reason: `step ${index}` });
      expect(result).toMatchObject({ ok: true, changed: true });
    });

    const record = getCampaign('c')!;
    expect(record).toMatchObject({ status: 'completed', startedAt: T(1), finishedAt: T(4) });
    expect(record.markers.map((marker) => marker.kind)).toEqual(['campaign_start', 'campaign_pause', 'campaign_resume']);
    expect(record.statusTransitions.map((entry) => [entry.from, entry.to, entry.actor, entry.reason])).toEqual([
      ['queued', 'running', 'github:alice', 'step 0'],
      ['running', 'paused', 'github:alice', 'step 1'],
      ['paused', 'running', 'github:alice', 'step 2'],
      ['running', 'completed', 'github:alice', 'step 3'],
    ]);

    // Terminal: nothing moves it, and finishedAt is never rewritten.
    expect(transitionCampaignStatus('c', 'running', { at: T(9) })).toMatchObject({
      ok: false,
      transition: { reasonCode: 'terminal_state' },
    });
    expect(getCampaign('c')).toMatchObject({ status: 'completed', finishedAt: T(4) });
  });

  it('does not let a metadata refresh rewrite lifecycle timestamps', () => {
    registerCampaign({ id: 'c', createdAt: START });
    transitionCampaignStatus('c', 'running', { at: T(1) });
    registerCampaign({ id: 'c', startedAt: T(30), finishedAt: T(31), name: 'renamed' });
    expect(getCampaign('c')).toMatchObject({ name: 'renamed', status: 'running', startedAt: T(1), finishedAt: undefined });
  });

  it('treats re-asserting the current status as an accepted no-op', () => {
    registerCampaign({ id: 'c', createdAt: START });
    transitionCampaignStatus('c', 'running', { at: T(1) });
    expect(transitionCampaignStatus('c', 'running', { at: T(2) })).toMatchObject({
      ok: true,
      changed: false,
      transition: { reasonCode: 'already_in_status' },
    });
    expect(getCampaign('c')?.startedAt).toBe(T(1));
  });

  it('logs applied and rejected transitions to the audit log with actor and reason', () => {
    registerCampaign({ id: 'c', createdAt: START });
    transitionCampaignStatus('c', 'completed', { actor: 'github:mallory', reason: 'shortcut' });
    transitionCampaignStatus('c', 'running', { actor: 'github:alice' });
    transitionCampaignStatus('c', 'running', { actor: 'github:alice' }); // no-op: not an event

    expect(
      getAuditLog().list().map(({ action, actor, target, metadata }) => ({ action, actor, target, metadata })),
    ).toEqual([
      {
        action: 'campaign.status.rejected',
        actor: 'github:mallory',
        target: 'c',
        metadata: { from: 'queued', to: 'completed', reasonCode: 'transition_not_allowed', reason: 'shortcut' },
      },
      {
        action: 'campaign.status.transition',
        actor: 'github:alice',
        target: 'c',
        metadata: { from: 'queued', to: 'running', reasonCode: 'transition_applied' },
      },
    ]);
    expect(getAuditLog().verify().status).toBe('intact');
  });

  it('keeps state consistent across random transition sequences', () => {
    // Deterministic LCG so a failure is reproducible.
    let seed = 0x2526;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    for (let campaign = 0; campaign < 200; campaign += 1) {
      const id = `walk-${campaign}`;
      resetAuditLog(); // each append re-checks the whole log; keep it per-walk sized
      registerCampaign({ id, createdAt: START });
      let ran = false;
      for (let step = 1; step <= 12; step += 1) {
        const before = structuredClone(getCampaign(id)!);
        const to = CAMPAIGN_STATUSES[Math.floor(next() * CAMPAIGN_STATUSES.length)];
        const result = transitionCampaignStatus(id, to, { at: T(campaign * 20 + step) });
        const after = getCampaign(id)!;

        expect(result.ok).toBe(canTransitionCampaign(before.status, to));
        if (!result.ok) {
          expect({ ...after, statusTransitions: [] }).toEqual({ ...before, statusTransitions: [] });
        }
        if (after.status === 'running') ran = true;
        // Invariants: finishedAt iff terminal; startedAt iff the campaign ever ran.
        expect(after.finishedAt !== undefined).toBe(['completed', 'cancelled', 'failed'].includes(after.status));
        expect(after.startedAt !== undefined).toBe(ran);
        expect(after.statusTransitions.at(-1)).toMatchObject({ from: before.status, to, allowed: result.ok });
      }
    }
  });
});
