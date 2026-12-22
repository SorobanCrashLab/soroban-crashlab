import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, status, successResponse } from '@/lib/api-response-utils';
import { parseBulkTriageRequest } from '@/lib/triage/bulk';
import { recordTriageAudit } from '@/lib/triage/audit';
import { buildTriageSeed } from '@/lib/triage/seed';
import { triageStore } from '@/lib/triage/store';
import {
  TRIAGE_STATUSES,
  isTriagePriority,
  isTriageStatus,
  type TriageStatus,
} from '@/lib/triage/types';
import { standardSizeLimitResponse } from '@/lib/request-size-limits';

export const dynamic = 'force-dynamic';

const DEFAULT_ORG = 'default';
const MAX_BODY_BYTES = 64 * 1024;

function orgFrom(request: NextRequest): string {
  return request.nextUrl.searchParams.get('orgId')?.trim() || DEFAULT_ORG;
}

function countByStatus(items: ReadonlyArray<{ status: TriageStatus }>): Record<TriageStatus, number> {
  const counts = Object.fromEntries(TRIAGE_STATUSES.map((value) => [value, 0])) as Record<
    TriageStatus,
    number
  >;
  for (const item of items) counts[item.status] += 1;
  return counts;
}

/**
 * GET /api/triage/queue?orgId=default
 *
 * Returns the persisted queue, priority-first. The default organisation is
 * seeded from the fixture runs on first read; seeding is idempotent, so a
 * maintainer's assignments survive reloads.
 */
export async function GET(request: NextRequest) {
  const orgId = orgFrom(request);

  if (orgId === DEFAULT_ORG) {
    await triageStore.seed(buildTriageSeed(orgId));
  }

  const items = await triageStore.list(orgId);
  return successResponse({
    items,
    counts: countByStatus(items),
    orgId,
  });
}

/**
 * POST /api/triage/queue
 *
 * Bulk mutation with per-item outcomes. A partially-applied batch returns 200
 * with `failed[]` populated; the caller keeps the successful rows and shows
 * the failures inline. Every accepted change is appended to the audit log
 * before the response is built.
 */
export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return standardSizeLimitResponse('The bulk request body is too large.', MAX_BODY_BYTES, raw.length);
  }

  let body: unknown;
  try {
    body = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return errorResponse('Expected a valid JSON body.', status.badRequest);
  }

  const parsed = parseBulkTriageRequest(body);
  if (!parsed.ok) return errorResponse(parsed.message, status.badRequest);

  const input = parsed.request;
  const orgId = input.orgId ?? orgFrom(request);
  const result = await triageStore.apply({ ...input, orgId });

  // Audit after the write: a rejected transition never produces an entry,
  // because `result.audit` only contains items that actually changed.
  const entries = recordTriageAudit(result.audit);

  return successResponse({
    updated: result.updated,
    unchanged: result.unchanged,
    failed: result.failed,
    progress: result.progress,
    audit: { appended: entries.length },
  });
}

export async function PATCH(request: NextRequest) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return standardSizeLimitResponse('The versioned update body is too large.', MAX_BODY_BYTES, raw.length);
  }

  let body: unknown;
  try {
    body = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return errorResponse('Expected a valid JSON body.', status.badRequest);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse('Expected a JSON object body.', status.badRequest);
  }
  const input = body as Record<string, unknown>;
  if (typeof input.id !== 'string' || !input.id.trim()
    || typeof input.expectedVersion !== 'number' || !Number.isSafeInteger(input.expectedVersion)
    || input.expectedVersion < 0) {
    return errorResponse('id and a non-negative expectedVersion are required.', status.badRequest);
  }

  const hasStatus = input.status !== undefined;
  const hasPriority = input.priority !== undefined;
  const hasAssignee = input.assignee !== undefined;
  if (!hasStatus && !hasPriority && !hasAssignee) {
    return errorResponse('Choose a status, priority, or assignee to update.', status.badRequest);
  }
  if (hasStatus && !isTriageStatus(input.status)) {
    return errorResponse('Unknown triage status.', status.badRequest);
  }
  if (hasPriority && !isTriagePriority(input.priority)) {
    return errorResponse('Unknown triage priority.', status.badRequest);
  }
  if (hasAssignee && input.assignee !== null && typeof input.assignee !== 'string') {
    return errorResponse('Assignee must be a string or null.', status.badRequest);
  }
  if (input.orgId !== undefined && (typeof input.orgId !== 'string' || !input.orgId.trim())) {
    return errorResponse('orgId must be a non-empty string when supplied.', status.badRequest);
  }

  const result = await triageStore.updateVersioned({
    id: input.id.trim(),
    expectedVersion: input.expectedVersion,
    actor: request.headers.get('x-crashlab-user')?.trim() || 'system',
    ...(typeof input.orgId === 'string' ? { orgId: input.orgId.trim() } : {}),
    ...(hasStatus ? { status: input.status as TriageStatus } : {}),
    ...(hasPriority ? { priority: input.priority as 'p0' | 'p1' | 'p2' | 'p3' } : {}),
    ...(hasAssignee ? { assignee: input.assignee as string | null } : {}),
  });

  if (result.kind === 'not-found') return errorResponse('Triage item not found.', status.notFound);
  if (result.kind === 'forbidden') return errorResponse('Triage item belongs to another organisation.', status.forbidden);
  if (result.kind === 'invalid') return errorResponse(result.message, status.badRequest);
  if (result.kind === 'conflict') {
    return NextResponse.json({
      error: 'This finding changed while you were editing it.',
      current: result.current,
    }, { status: status.conflict });
  }

  const audit = result.audit ? recordTriageAudit([result.audit]) : [];
  return successResponse({ item: result.item, audit: { appended: audit.length } });
}
