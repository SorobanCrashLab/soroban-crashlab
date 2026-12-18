/**
 * POST /api/integrations/pagerduty/events (#2202)
 *
 * Bidirectional incident sync endpoint. Unlike `/pagerduty/webhook` (which
 * mirrors ack/resolve into the dashboard alert list), this route keeps the
 * CrashLab <-> PagerDuty incident links in step so a resolve in either system
 * closes the other and late webhooks cannot reopen a resolved incident.
 */

import { NextResponse } from 'next/server';
import {
  applyPagerDutyWebhook,
  createInMemoryIncidentSyncStore,
  type IncidentSyncStore,
} from '@/integrations/slack-pagerduty/incidentSync';
import { verifyPagerDutySignature } from '@/lib/notifications/pagerduty-signature';

let syncStore: IncidentSyncStore | null = null;

export function getIncidentSyncStore(): IncidentSyncStore {
  if (!syncStore) syncStore = createInMemoryIncidentSyncStore();
  return syncStore;
}

export async function POST(request: Request): Promise<Response> {
  const secret =
    process.env.PAGERDUTY_EVENTS_WEBHOOK_SECRET?.trim() ??
    process.env.PAGERDUTY_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: 'PagerDuty webhook secret is not configured' },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  if (!verifyPagerDutySignature(rawBody, request.headers.get('x-pagerduty-signature'), secret)) {
    return NextResponse.json({ error: 'Invalid PagerDuty signature' }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const result = applyPagerDutyWebhook(getIncidentSyncStore(), payload);
  return NextResponse.json({
    received: result.events.length,
    summary: result.summary,
  });
}
