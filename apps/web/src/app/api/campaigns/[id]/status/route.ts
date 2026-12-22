import { NextRequest } from 'next/server';
import { z } from 'zod';
import { successResponse } from '@/lib/api-response-utils';
import {
  CAMPAIGN_STATUSES,
  transitionCampaignStatus,
} from '@/lib/campaigns/campaign-registry';
import { withCsrfGuard } from '@/lib/csrf';
import { codedErrorResponse, ERROR_CODES } from '@/lib/error-codes';
import { resolvePrincipal } from '@/lib/rbac';
import { readJsonBody, withRouteErrorHandling } from '@/lib/route-handler';

const transitionRequestSchema = z.object({
  status: z.enum(CAMPAIGN_STATUSES),
  reason: z.string().trim().min(1).max(500).optional(),
});

/**
 * POST /api/campaigns/[id]/status (#2526)
 *
 * The only way a campaign's status changes over the API. Body:
 * `{ status, reason? }`. Every request goes through the registry's guarded
 * state machine and is recorded, with the caller and reason, on the
 * campaign's transition trail and in the audit log.
 *  - legal transition           → 200 `{ campaign, transition, changed: true }`
 *  - same status (no-op)        → 200 with `changed: false`
 *  - skipped / terminal state   → 409 CAMPAIGN_TRANSITION_NOT_ALLOWED; nothing changes
 *  - unknown campaign           → 404 NOT_FOUND
 *  - malformed body             → 400 VALIDATION_ERROR
 */
export const POST = withCsrfGuard(
  withRouteErrorHandling(
    'POST /api/campaigns/[id]/status',
    async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
      const { id } = await params;
      const parsedBody = await readJsonBody(request);
      if ('error' in parsedBody) return parsedBody.error;
      const parsed = transitionRequestSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        return codedErrorResponse(
          'VALIDATION_ERROR',
          `"status" must be one of ${CAMPAIGN_STATUSES.join(', ')}; "reason" is optional text.`,
        );
      }

      const principal = await resolvePrincipal(request);
      const result = transitionCampaignStatus(id, parsed.data.status, {
        actor: principal.subject,
        reason: parsed.data.reason,
      });

      if (!result.ok && result.error === 'not_found') {
        return codedErrorResponse('NOT_FOUND', 'Campaign not found.');
      }
      if (!result.ok) {
        const { from, to, reasonCode } = result.transition;
        const entry = ERROR_CODES.CAMPAIGN_TRANSITION_NOT_ALLOWED;
        return Response.json(
          {
            error: `A campaign cannot move from "${from}" to "${to}".`,
            code: entry.code,
            transition: { from, to, reasonCode },
          },
          { status: entry.httpStatus },
        );
      }

      const { record, transition, changed } = result;
      return successResponse({
        campaign: {
          id: record.id,
          status: record.status,
          createdAt: record.createdAt,
          startedAt: record.startedAt,
          finishedAt: record.finishedAt,
        },
        transition,
        changed,
      });
    },
  ),
);
