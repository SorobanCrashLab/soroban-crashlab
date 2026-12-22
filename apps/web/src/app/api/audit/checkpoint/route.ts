import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, successResponse } from '@/lib/api-response-utils';
import { ERROR_CODES } from '@/lib/error-codes';
import { getAuditLog } from '@/lib/audit/audit-sink';
import { checkpointIfIntact } from '@/lib/audit/audit-checkpoint';
import { getAuditCheckpointKey, getAuditCheckpointStore, resolveAuditViewer } from '@/lib/audit/audit-access';

/**
 * POST /api/audit/checkpoint (#1895, #2523)
 *
 * Signs the current chain head and stores it apart from the log. Run
 * periodically (cron) so verification can detect rewrites and truncation.
 * A log that no longer verifies against the current anchor is never signed:
 * that would turn the tampering into a valid new anchor. It is refused with
 * 409 and the integrity report naming the first bad entry.
 */
export async function POST(request: NextRequest) {
  const viewer = await resolveAuditViewer(request);
  if (!viewer.ok) return errorResponse(viewer.message, viewer.status);

  const key = getAuditCheckpointKey();
  if (!key) return errorResponse('CRASHLAB_AUDIT_CHECKPOINT_KEY is not configured.', 503);

  const attempt = checkpointIfIntact(getAuditLog().list(), getAuditCheckpointStore(), key);
  if (!attempt.ok) {
    const entry = ERROR_CODES.AUDIT_INTEGRITY_CONFLICT;
    return NextResponse.json(
      { error: entry.message, code: entry.code, integrity: attempt.integrity },
      { status: entry.httpStatus },
    );
  }
  const { checkpoint } = attempt;
  if (!checkpoint) return successResponse({ checkpoint: null });
  return successResponse({ checkpoint: { sequence: checkpoint.sequence, headHash: checkpoint.headHash, signedAt: checkpoint.signedAt } });
}
