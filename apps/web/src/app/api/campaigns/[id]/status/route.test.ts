import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';
import { POST as createCampaign } from '../../route';
import { GET as getTimeline } from '../timeline/route';
import { getAuditLog, resetAuditLog } from '@/lib/audit';
import { getCampaign, resetCampaignRegistry } from '@/lib/campaigns/campaign-registry';
import { matchRouteCatalogEntry } from '@/lib/route-catalog';
import { InMemoryIdempotencyStore, resetIdempotencyStore } from '@/lib/storage/idempotency-store';
import { resetPrincipalLimiters } from '@/lib/rate-limit';
import { assignRole } from '@/lib/storage/role-store';

const CONFIG = { seedSource: 'random', authMode: 'none', parallelism: 4, timeoutSeconds: 3600 };

function transition(id: string, body: unknown, headers: Record<string, string> = { Origin: 'http://localhost' }) {
  return POST(
    new NextRequest(`http://localhost/api/campaigns/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

async function newCampaign(): Promise<string> {
  const res = await createCampaign(
    new NextRequest('http://localhost/api/campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify(CONFIG),
    }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { campaign: { id: string } } }).data.campaign.id;
}

async function timelineStatus(id: string): Promise<string> {
  const res = await getTimeline(new NextRequest(`http://localhost/api/campaigns/${id}/timeline`), {
    params: Promise.resolve({ id }),
  });
  return ((await res.json()) as { data: { campaign: { status: string } } }).data.campaign.status;
}

describe('POST /api/campaigns/[id]/status (#2526)', () => {
  beforeEach(async () => {
    await assignRole({ identityType: 'anonymous' as never, identityValue: 'anonymous', role: 'maintainer' });
    resetIdempotencyStore(new InMemoryIdempotencyStore());
    resetPrincipalLimiters();
    resetCampaignRegistry();
    resetAuditLog();
  });
  afterEach(() => resetIdempotencyStore());

  it('is registered with the central route guard as a maintainer mutation', () => {
    expect(matchRouteCatalogEntry('POST', '/api/campaigns/campaign-1/status')).toMatchObject({
      path: '/api/campaigns/[id]/status',
      authClass: 'session',
      requiredCapability: { role: 'maintainer' },
    });
  });

  it('returns 409 for a skipped state and leaves the campaign untouched', async () => {
    const id = await newCampaign();
    for (const status of ['completed', 'paused']) {
      const res = await transition(id, { status, reason: 'skip' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'CAMPAIGN_TRANSITION_NOT_ALLOWED',
        transition: { from: 'queued', to: status, reasonCode: 'transition_not_allowed' },
      });
    }
    expect(await timelineStatus(id)).toBe('queued');
    expect(getCampaign(id)).toMatchObject({ status: 'queued', startedAt: undefined, finishedAt: undefined });
  });

  it('walks a legal lifecycle, then refuses to leave a terminal state', async () => {
    const id = await newCampaign();
    for (const status of ['running', 'paused', 'running', 'completed']) {
      const res = await transition(id, { status });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject({ changed: true, campaign: { status } });
    }
    const record = getCampaign(id)!;
    expect(record.startedAt).toBeDefined();
    expect(record.finishedAt).toBeDefined();

    const reopen = await transition(id, { status: 'running' });
    expect(reopen.status).toBe(409);
    expect((await reopen.json()).transition).toMatchObject({ reasonCode: 'terminal_state' });
    expect(await timelineStatus(id)).toBe('completed');
  });

  it('treats re-asserting the current status as a no-op', async () => {
    const id = await newCampaign();
    await transition(id, { status: 'running' });
    const again = await transition(id, { status: 'running' });
    expect(again.status).toBe(200);
    expect((await again.json()).data).toMatchObject({ changed: false, transition: { reasonCode: 'already_in_status' } });
  });

  it('logs every transition and refusal with the caller and reason', async () => {
    const id = await newCampaign();
    await transition(id, { status: 'completed', reason: 'shortcut' });
    await transition(id, { status: 'running', reason: 'worker picked it up' });

    const events = getAuditLog()
      .list()
      .filter((entry) => entry.action.startsWith('campaign.status'))
      .map(({ action, actor, target, metadata }) => ({ action, actor, target, metadata }));
    expect(events).toEqual([
      {
        action: 'campaign.status.rejected',
        actor: 'anonymous',
        target: id,
        metadata: { from: 'queued', to: 'completed', reasonCode: 'transition_not_allowed', reason: 'shortcut' },
      },
      {
        action: 'campaign.status.transition',
        actor: 'anonymous',
        target: id,
        metadata: { from: 'queued', to: 'running', reasonCode: 'transition_applied', reason: 'worker picked it up' },
      },
    ]);
    expect(getCampaign(id)?.statusTransitions.map((entry) => entry.reason)).toEqual(['shortcut', 'worker picked it up']);
  });

  it('rejects unknown campaigns, unknown statuses and cross-origin requests', async () => {
    expect((await transition('missing', { status: 'running' })).status).toBe(404);

    const id = await newCampaign();
    const invalid = await transition(id, { status: 'archived' });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).code).toBe('VALIDATION_ERROR');

    const crossOrigin = await transition(id, { status: 'running' }, { Origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
    expect(getCampaign(id)?.status).toBe('queued');
  });
});
