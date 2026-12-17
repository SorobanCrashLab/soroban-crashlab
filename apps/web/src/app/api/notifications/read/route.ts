import { NextRequest } from 'next/server';
import { logger } from '@/lib/logger';
import { successResponse } from '@/lib/api-response-utils';

/**
 * POST /api/notifications/read (#2517).
 *
 * Authoritative sink for notification read-state mutations from the
 * notification centre. The optional feed keeps its own read flags; this route
 * layers acknowledged local mutations on top so a poll cannot resurrect an
 * unread item that the user already dismissed.
 *
 * The backing store is an append-only in-memory journal, mirroring the
 * mock-first posture of the rest of the notifications stack (`GET
 * /api/notifications` returns fixtures when no feed URL is configured). No
 * external dependency is required; swapping the journal for a durable store is a
 * single-module change.
 */

interface ReadMutation {
  id: string;
  read: boolean;
  acknowledgedAt: string;
}

const READ_JOURNAL: ReadMutation[] = [];
const MAX_JOURNAL_ENTRIES = 10_000;

function parseReadMutation(payload: unknown): ReadMutation | null {
  if (!payload || typeof payload !== 'object') return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 512) return null;
  if (typeof row.read !== 'boolean') return null;
  return {
    id: row.id,
    read: row.read,
    acknowledgedAt: new Date().toISOString(),
  };
}

export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return successResponse({ accepted: false, reason: 'invalid-json' }, { status: 400 });
  }

  const mutation = parseReadMutation(payload);
  if (!mutation) {
    return successResponse({ accepted: false, reason: 'invalid-payload' }, { status: 400 });
  }

  READ_JOURNAL.push(mutation);
  if (READ_JOURNAL.length > MAX_JOURNAL_ENTRIES) {
    READ_JOURNAL.shift();
  }

  return successResponse({
    accepted: true,
    id: mutation.id,
    read: mutation.read,
    acknowledgedAt: mutation.acknowledgedAt,
  });
}

export async function GET() {
  try {
    const acknowledged = new Map<string, boolean>();
    for (const entry of READ_JOURNAL) {
      acknowledged.set(entry.id, entry.read);
    }
    const reads = Array.from(acknowledged.entries()).map(([id, read]) => ({ id, read }));
    return successResponse({ reads, total: reads.length });
  } catch (error) {
    logger.error('GET /api/notifications/read failed', { error });
    return successResponse({ reads: [], total: 0 });
  }
}
