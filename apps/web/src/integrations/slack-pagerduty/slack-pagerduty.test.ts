import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  CRASHLAB_SLASH_COMMAND,
  parseCrashLabCommand,
  parseSlashCommandForm,
  tokenizeCommandText,
} from './slashCommands';
import {
  createInMemoryCommandDataSource,
  runSlashCommand,
  type SlashCommandDataSource,
} from './commandHandler';
import { buildHelpResponse, type RunSummary } from './slackBlocks';
import {
  buildDedupKey,
  dedupKeyFromInbound,
  eventActionForStatus,
  mapPagerDutySeverityToCrashLab,
  mapSeverityToPagerDuty,
  urgencyForSeverity,
} from './pagerdutySeverity';
import {
  applyInboundPagerDutyEvent,
  applyPagerDutyWebhook,
  createInMemoryIncidentSyncStore,
  parsePagerDutyWebhook,
  syncInternalChange,
  type InternalCrashChange,
} from './incidentSync';
import { POST as slackCommandRoute } from '@/app/api/integrations/slack/commands/route';
import { POST as pagerdutyEventsRoute } from '@/app/api/integrations/pagerduty/events/route';
import { signSlackRequest } from '@/lib/integrations/slack-signature';

const envelope = {
  command: CRASHLAB_SLASH_COMMAND,
  text: '',
  userId: 'U123',
  userName: 'alice',
  channelId: 'C1',
  teamId: 'T1',
};

const run: RunSummary = {
  runId: 'run-1',
  campaign: 'nightly',
  status: 'failed',
  crashCount: 2,
  uniqueCrashCount: 2,
  coveragePercent: 81.25,
  startedAt: '2026-01-01T00:00:00.000Z',
  dashboardUrl: 'https://crashlab.dev/runs/run-1',
};

function seededSource(): SlashCommandDataSource {
  return createInMemoryCommandDataSource({
    runs: [run],
    crashes: {
      'run-1': [
        {
          clusterId: 'cl-1',
          signature: 'panic at src/lib.rs:42',
          crashType: 'panic',
          severity: 'critical',
          occurrences: 3,
          file: 'src/lib.rs',
          line: 42,
        },
        {
          clusterId: 'cl-2',
          signature: 'overflow at src/math.rs:7',
          crashType: 'overflow',
          severity: 'low',
          occurrences: 1,
        },
      ],
    },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('slash command parsing', () => {
  it('tokenises whitespace, smart quotes and surrounding quotes', () => {
    expect(tokenizeCommandText('  status   “run-1”  ')).toEqual(['status', 'run-1']);
    expect(tokenizeCommandText('assign run-1 cl-1 "@bob"')).toEqual([
      'assign',
      'run-1',
      'cl-1',
      '@bob',
    ]);
    expect(tokenizeCommandText('')).toEqual([]);
  });

  it('parses every supported subcommand', () => {
    expect(parseCrashLabCommand('')).toEqual({ ok: true, command: { name: 'help' } });
    expect(parseCrashLabCommand('help')).toEqual({ ok: true, command: { name: 'help' } });
    expect(parseCrashLabCommand('runs')).toEqual({ ok: true, command: { name: 'runs' } });
    expect(parseCrashLabCommand('status run-1')).toEqual({
      ok: true,
      command: { name: 'status', runId: 'run-1' },
    });
    expect(parseCrashLabCommand('crash run-1')).toEqual({
      ok: true,
      command: { name: 'crash', runId: 'run-1' },
    });
    expect(parseCrashLabCommand('crash run-1 cl-2')).toEqual({
      ok: true,
      command: { name: 'crash', runId: 'run-1', clusterId: 'cl-2' },
    });
    expect(parseCrashLabCommand('assign run-1 cl-2 @alice')).toEqual({
      ok: true,
      command: { name: 'assign', runId: 'run-1', clusterId: 'cl-2', assignee: 'alice' },
    });
    expect(parseCrashLabCommand('resolve run-1 cl-2')).toEqual({
      ok: true,
      command: { name: 'resolve', runId: 'run-1', clusterId: 'cl-2' },
    });
  });

  it('rejects malformed commands with usage', () => {
    for (const text of [
      'status',
      'status bad/id',
      'crash',
      'crash run-1 bad/cluster',
      'assign run-1 cl-2',
      'assign run-1 cl-2 @bad handle',
      'resolve run-1',
      'bogus',
    ]) {
      const parsed = parseCrashLabCommand(text);
      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) expect(parsed.usage).toContain('/crashlab status');
    }
  });

  it('validates the Slack form envelope', () => {
    const form = new URLSearchParams({
      command: '/crashlab',
      text: 'status run-1',
      user_id: 'U1',
      user_name: 'alice',
      channel_id: 'C1',
      team_id: 'T1',
    });
    const parsed = parseSlashCommandForm(form);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.envelope.text).toBe('status run-1');

    expect(parseSlashCommandForm(new URLSearchParams({ command: '/other' })).ok).toBe(false);
    expect(parseSlashCommandForm(new URLSearchParams({ command: '/crashlab' })).ok).toBe(false);
  });
});

describe('/crashlab command handler', () => {
  it('returns help and runs listings', async () => {
    const source = seededSource();
    const help = await runSlashCommand({ ...envelope, text: 'help' }, source);
    expect(help.response_type).toBe('ephemeral');
    expect(help.text).toBe('CrashLab slash commands');

    const runs = await runSlashCommand({ ...envelope, text: 'runs' }, source);
    expect(runs.text).toBe('1 recent runs');
    expect(JSON.stringify(runs.blocks)).toContain('run-1');

    const empty = await runSlashCommand(
      { ...envelope, text: 'runs' },
      createInMemoryCommandDataSource(),
    );
    expect(empty.text).toContain('No fuzzing runs');

    expect(buildHelpResponse().blocks.length).toBeGreaterThanOrEqual(3);
  });

  it('reports run status with coverage and link button', async () => {
    const response = await runSlashCommand({ ...envelope, text: 'status run-1' }, seededSource());
    const body = JSON.stringify(response.blocks);
    expect(response.text).toContain('run-1');
    expect(body).toContain('*failed*');
    expect(body).toContain('81.3% coverage');
    expect(body).toContain('https://crashlab.dev/runs/run-1');

    const missing = await runSlashCommand({ ...envelope, text: 'status nope' }, seededSource());
    expect(missing.text).toContain('was not found');
  });

  it('lists crashes and filters to a single cluster', async () => {
    const all = await runSlashCommand({ ...envelope, text: 'crash run-1' }, seededSource());
    expect(all.text).toBe('2 crash clusters in run run-1');
    expect(JSON.stringify(all.blocks)).toContain('cl-1');
    expect(JSON.stringify(all.blocks)).toContain('cl-2');

    const one = await runSlashCommand({ ...envelope, text: 'crash run-1 cl-2' }, seededSource());
    expect(JSON.stringify(one.blocks)).toContain('cl-2');
    expect(JSON.stringify(one.blocks)).not.toContain('cl-1');

    const missing = await runSlashCommand({ ...envelope, text: 'crash run-1 cl-9' }, seededSource());
    expect(missing.text).toContain('was not found');
  });

  it('handles no-crash runs and caps crash lists at ten', async () => {
    const source = createInMemoryCommandDataSource({
      runs: [
        { ...run, runId: 'run-0', crashCount: 0 },
        { ...run, runId: 'run-2', crashCount: 12 },
      ],
      crashes: {
        'run-2': Array.from({ length: 12 }, (_, index) => ({
          clusterId: `cl-${index}`,
          signature: `sig-${index}`,
          crashType: 'panic',
          severity: 'medium' as const,
          occurrences: 1,
        })),
      },
    });
    const none = await runSlashCommand({ ...envelope, text: 'crash run-0' }, source);
    expect(none.text).toContain('No crashes recorded');

    const many = await runSlashCommand({ ...envelope, text: 'crash run-2' }, source);
    expect(many.text).toBe('12 crash clusters in run run-2');
    expect(JSON.stringify(many.blocks)).toContain('Showing the top 10');
  });

  it('assigns idempotently and reports previous assignee', async () => {
    const source = seededSource();
    const first = await runSlashCommand({ ...envelope, text: 'assign run-1 cl-1 @bob' }, source);
    expect(first.text).toBe('Assigned cl-1 to @bob');
    expect(JSON.stringify(first.blocks)).toContain('_by @alice_');
    expect((await source.getTriage('run-1', 'cl-1'))?.assignee).toBe('bob');

    const again = await runSlashCommand({ ...envelope, text: 'assign run-1 cl-1 @bob' }, source);
    expect(again.text).toBe('cl-1 is already assigned to @bob');

    const unknown = await runSlashCommand({ ...envelope, text: 'assign run-1 cl-9 @bob' }, source);
    expect(unknown.text).toContain('was not found');
  });

  it('resolves once and keeps the first resolver on repeat', async () => {
    const source = seededSource();
    const first = await runSlashCommand(
      { ...envelope, text: 'resolve run-1 cl-1' },
      source,
    );
    expect(first.text).toBe('Resolved cl-1');
    const record = await source.getTriage('run-1', 'cl-1');
    expect(record?.resolved).toBe(true);
    expect(record?.resolvedBy).toBe('@alice');

    const again = await runSlashCommand(
      { ...envelope, text: 'resolve run-1 cl-1' },
      source,
    );
    expect(again.text).toBe('cl-1 was already resolved');

    const missing = await runSlashCommand({ ...envelope, text: 'resolve run-1 cl-9' }, source);
    expect(missing.text).toContain('was not found');
  });
});

describe('PagerDuty severity mapping and dedup keys', () => {
  it('maps CrashLab severities to PagerDuty severities', () => {
    expect(mapSeverityToPagerDuty('critical')).toBe('critical');
    expect(mapSeverityToPagerDuty('high')).toBe('error');
    expect(mapSeverityToPagerDuty('medium')).toBe('warning');
    expect(mapSeverityToPagerDuty('low')).toBe('info');
    expect(mapSeverityToPagerDuty('info')).toBe('info');
    expect(mapSeverityToPagerDuty(undefined)).toBe('info');
  });

  it('maps PagerDuty severities back to CrashLab severities', () => {
    expect(mapPagerDutySeverityToCrashLab('critical')).toBe('critical');
    expect(mapPagerDutySeverityToCrashLab('error')).toBe('high');
    expect(mapPagerDutySeverityToCrashLab('warning')).toBe('medium');
    expect(mapPagerDutySeverityToCrashLab('info')).toBe('info');
    expect(mapPagerDutySeverityToCrashLab('unknown')).toBe('info');
    expect(urgencyForSeverity('critical')).toBe('high');
    expect(urgencyForSeverity('low')).toBe('low');
    expect(eventActionForStatus('triggered')).toBe('trigger');
    expect(eventActionForStatus('acknowledged')).toBe('acknowledge');
    expect(eventActionForStatus('resolved')).toBe('resolve');
  });

  it('builds stable, bounded dedup keys per run and signature', () => {
    const key = buildDedupKey('run-1', 'x'.repeat(500));
    expect(key).toMatch(/^crashlab:run-1:[a-f0-9]{32}$/);
    expect(key.length).toBeLessThan(255);
    expect(buildDedupKey('run-1', 'x'.repeat(500))).toBe(key);
    expect(buildDedupKey('run-2', 'x'.repeat(500))).not.toBe(key);
    expect(buildDedupKey('run-1', 'other')).not.toBe(key);
  });

  it('prefers incident_key and falls back to incident id', () => {
    expect(dedupKeyFromInbound({ incidentKey: 'crashlab:r:s', incidentId: 'P1' })).toBe(
      'crashlab:r:s',
    );
    expect(dedupKeyFromInbound({ incidentId: 'P1' })).toBe('pagerduty:P1');
    expect(dedupKeyFromInbound({})).toBeUndefined();
  });
});

describe('bidirectional incident sync', () => {
  const baseChange: InternalCrashChange = {
    runId: 'run-1',
    clusterId: 'cl-1',
    signature: 'panic at src/lib.rs:42',
    summary: 'critical panic in src/lib.rs',
    severity: 'critical',
    crashType: 'panic',
    dashboardUrl: 'https://crashlab.dev/runs/run-1',
    status: 'triggered',
  };

  it('emits a trigger event on first sync and suppresses duplicates', () => {
    const store = createInMemoryIncidentSyncStore();
    const first = syncInternalChange(store, baseChange, new Date('2026-01-01T00:00:00Z'));
    expect(first.applied).toBe(true);
    if (!first.applied) return;
    expect(first.event.event_action).toBe('trigger');
    expect(first.event.dedup_key).toBe(buildDedupKey('run-1', baseChange.signature));
    expect(first.event.routing_key).toBeUndefined();
    expect(first.event.payload).toMatchObject({
      severity: 'critical',
      source: 'crashlab',
      custom_details: {
        run_id: 'run-1',
        cluster_id: 'cl-1',
        crash_type: 'panic',
        urgency: 'high',
      },
    });

    const again = syncInternalChange(store, baseChange);
    expect(again.applied).toBe(false);
    if (!again.applied) expect(again.reason).toBe('duplicate');
  });

  it('emits acknowledge then resolve events, and treats resolved as terminal', () => {
    const store = createInMemoryIncidentSyncStore();
    syncInternalChange(store, baseChange);
    const ack = syncInternalChange(store, { ...baseChange, status: 'acknowledged' });
    expect(ack.applied).toBe(true);
    if (ack.applied) expect(ack.event.event_action).toBe('acknowledge');

    const resolved = syncInternalChange(store, { ...baseChange, status: 'resolved' });
    expect(resolved.applied).toBe(true);
    if (resolved.applied) expect(resolved.event.event_action).toBe('resolve');

    const reopen = syncInternalChange(store, { ...baseChange, status: 'triggered' });
    expect(reopen.applied).toBe(false);
    if (!reopen.applied) expect(reopen.reason).toBe('already-resolved');
    expect(store.all()).toHaveLength(1);
    expect(store.get(buildDedupKey('run-1', baseChange.signature))?.status).toBe('resolved');
  });

  it('normalises v3 and legacy PagerDuty webhook payloads', () => {
    const v3 = parsePagerDutyWebhook({
      event: {
        id: 'evt-1',
        event_type: 'incident.acknowledged',
        occurred_at: '2026-01-01T00:01:00Z',
        agent: { summary: 'Bob' },
        data: {
          id: 'P1',
          incident_key: 'crashlab:run-1:abc',
          title: 'panic',
          severity: 'error',
          html_url: 'https://pagerduty.example/incidents/P1',
        },
      },
    });
    expect(v3).toEqual([
      {
        eventId: 'evt-1',
        eventType: 'incident.acknowledged',
        dedupKey: 'crashlab:run-1:abc',
        incidentId: 'P1',
        status: 'acknowledged',
        severity: 'high',
        summary: 'panic',
        htmlUrl: 'https://pagerduty.example/incidents/P1',
        agent: 'Bob',
        occurredAt: '2026-01-01T00:01:00Z',
      },
    ]);

    const legacy = parsePagerDutyWebhook({
      messages: [
        {
          id: 'm1',
          event: 'incident.resolved',
          incident: { id: 'P2', incident_key: 'crashlab:run-2:def', description: 'overflow' },
        },
        { event: 'incident.triggered', incident: { id: 'P3' } },
        { event: 'incident.unknown', incident: { id: 'P4', incident_key: 'k' } },
      ],
    });
    expect(legacy).toHaveLength(2);
    expect(legacy[0]).toMatchObject({ eventId: 'm1', dedupKey: 'crashlab:run-2:def', status: 'resolved' });
    expect(legacy[1]).toMatchObject({ dedupKey: 'pagerduty:P3', status: 'triggered' });

    expect(parsePagerDutyWebhook(null)).toEqual([]);
    expect(parsePagerDutyWebhook({ event: { event_type: 'incident.acknowledged' } })).toEqual([]);
  });

  it('applies inbound ack/resolve to linked incidents only', () => {
    const store = createInMemoryIncidentSyncStore();
    const out = syncInternalChange(store, baseChange, new Date('2026-01-01T00:00:00Z'));
    if (!out.applied) throw new Error('expected trigger');
    const dedupKey = out.link.dedupKey;

    const unlinked = applyInboundPagerDutyEvent(store, {
      eventType: 'incident.resolved',
      dedupKey: 'crashlab:other',
      status: 'resolved',
    });
    expect(unlinked.applied).toBe(false);
    if (!unlinked.applied) expect(unlinked.reason).toBe('not-linked');

    const ack = applyInboundPagerDutyEvent(
      store,
      {
        eventId: 'evt-1',
        eventType: 'incident.acknowledged',
        dedupKey,
        incidentId: 'P1',
        status: 'acknowledged',
        htmlUrl: 'https://pagerduty.example/incidents/P1',
      },
      new Date('2026-01-01T00:05:00Z'),
    );
    expect(ack.applied).toBe(true);
    if (ack.applied) {
      expect(ack.previousStatus).toBe('triggered');
      expect(ack.link.status).toBe('acknowledged');
      expect(ack.link.incidentId).toBe('P1');
      expect(ack.link.lastSyncedFrom).toBe('pagerduty');
    }
    expect(store.getByIncidentId('P1')?.dedupKey).toBe(dedupKey);

    const duplicate = applyInboundPagerDutyEvent(store, {
      eventType: 'incident.acknowledged',
      dedupKey,
      status: 'acknowledged',
    });
    expect(duplicate.applied).toBe(false);
    if (!duplicate.applied) expect(duplicate.reason).toBe('duplicate');

    const resolved = applyInboundPagerDutyEvent(store, {
      eventType: 'incident.resolved',
      dedupKey,
      status: 'resolved',
    });
    expect(resolved.applied).toBe(true);
    if (resolved.applied) expect(resolved.link.status).toBe('resolved');

    const stale = applyInboundPagerDutyEvent(store, {
      eventType: 'incident.triggered',
      dedupKey,
      status: 'triggered',
    });
    expect(stale.applied).toBe(false);
    if (!stale.applied) expect(stale.reason).toBe('stale');
    expect(store.get(dedupKey)?.status).toBe('resolved');
  });

  it('summarises a webhook batch', () => {
    const store = createInMemoryIncidentSyncStore();
    const out = syncInternalChange(store, baseChange);
    if (!out.applied) throw new Error('expected trigger');
    const key = out.link.dedupKey;

    const result = applyPagerDutyWebhook(store, {
      event: {
        event_type: 'incident.resolved',
        data: { id: 'P9', incident_key: key },
      },
    });
    expect(result.summary).toEqual({ created: 0, acknowledged: 0, resolved: 1, ignored: 0 });
    expect(result.events).toHaveLength(1);
    expect(result.results[0].applied).toBe(true);

    const unlinked = applyPagerDutyWebhook(store, {
      event: { event_type: 'incident.resolved', data: { id: 'P10', incident_key: 'nope' } },
    });
    expect(unlinked.summary.ignored).toBe(1);
  });
});

describe('integration routes', () => {
  it('rejects unsigned, stale and wrong-secret Slack command requests', async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', '');
    const unconfigured = await slackCommandRoute(new Request('https://crashlab.dev/api/integrations/slack/commands', { method: 'POST', body: '' }));
    expect(unconfigured.status).toBe(503);

    vi.stubEnv('SLACK_SIGNING_SECRET', 'slack-secret');
    const body = 'command=%2Fcrashlab&text=help&user_id=U1&channel_id=C1';
    const missing = await slackCommandRoute(
      new Request('https://crashlab.dev/api/integrations/slack/commands', { method: 'POST', body }),
    );
    expect(missing.status).toBe(401);

    const now = Math.floor(Date.now() / 1000);
    const stale = await slackCommandRoute(
      new Request('https://crashlab.dev/api/integrations/slack/commands', {
        method: 'POST',
        body,
        headers: {
          'x-slack-request-timestamp': String(now - 3600),
          'x-slack-signature': signSlackRequest('slack-secret', String(now - 3600), body),
        },
      }),
    );
    expect(stale.status).toBe(401);
    expect(stale.headers.get('x-slack-reject-reason')).toBe('stale-timestamp');

    const wrongSecret = await slackCommandRoute(
      new Request('https://crashlab.dev/api/integrations/slack/commands', {
        method: 'POST',
        body,
        headers: {
          'x-slack-request-timestamp': String(now),
          'x-slack-signature': signSlackRequest('other', String(now), body),
        },
      }),
    );
    expect(wrongSecret.status).toBe(401);
  });

  it('answers a signed Slack slash command', async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', 'slack-secret');
    const body = new URLSearchParams({
      command: '/crashlab',
      text: 'help',
      user_id: 'U1',
      user_name: 'alice',
      channel_id: 'C1',
      team_id: 'T1',
    }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await slackCommandRoute(
      new Request('https://crashlab.dev/api/integrations/slack/commands', {
        method: 'POST',
        body,
        headers: {
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': signSlackRequest('slack-secret', timestamp, body),
        },
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { response_type: string; text: string };
    expect(payload.response_type).toBe('ephemeral');
    expect(payload.text).toBe('CrashLab slash commands');

    const bad = new Request('https://crashlab.dev/api/integrations/slack/commands', {
      method: 'POST',
      body: 'command=%2Fother&user_id=U1&channel_id=C1',
      headers: {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': signSlackRequest('slack-secret', timestamp, 'command=%2Fother&user_id=U1&channel_id=C1'),
      },
    });
    expect((await slackCommandRoute(bad)).status).toBe(400);
  });

  it('verifies and applies PagerDuty event webhooks', async () => {
    vi.stubEnv('PAGERDUTY_WEBHOOK_SECRET', '');
    const unconfigured = await pagerdutyEventsRoute(
      new Request('https://crashlab.dev/api/integrations/pagerduty/events', { method: 'POST', body: '{}' }),
    );
    expect(unconfigured.status).toBe(503);

    vi.stubEnv('PAGERDUTY_WEBHOOK_SECRET', 'pd-secret');
    const body = JSON.stringify({
      event: { event_type: 'incident.resolved', data: { id: 'P99', incident_key: 'unknown-key' } },
    });
    const signature = `v1=${createHmac('sha256', 'pd-secret').update(body).digest('hex')}`;

    const unsigned = await pagerdutyEventsRoute(
      new Request('https://crashlab.dev/api/integrations/pagerduty/events', { method: 'POST', body }),
    );
    expect(unsigned.status).toBe(401);

    const invalidJson = await pagerdutyEventsRoute(
      new Request('https://crashlab.dev/api/integrations/pagerduty/events', {
        method: 'POST',
        body: 'not-json',
        headers: {
          'x-pagerduty-signature': `v1=${createHmac('sha256', 'pd-secret').update('not-json').digest('hex')}`,
        },
      }),
    );
    expect(invalidJson.status).toBe(400);

    const ok = await pagerdutyEventsRoute(
      new Request('https://crashlab.dev/api/integrations/pagerduty/events', {
        method: 'POST',
        body,
        headers: { 'x-pagerduty-signature': signature },
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      received: 1,
      summary: { created: 0, acknowledged: 0, resolved: 0, ignored: 1 },
    });
  });
});
