import { NextRequest } from 'next/server';
import { successResponse } from '@/lib/api-response-utils';
import { withRouteErrorHandling } from '@/lib/route-handler';
import { getWebhookRecovery } from '@/lib/webhook-recovery';
import { runWebhookRecoveryPass, verifyIncomingWebhookRequest } from '../_recovery';

/**
 * POST /api/webhooks/recovery — runs one webhook-recovery tick (#1635).
 *
 * The same pass also runs on every `POST /api/schedules/tick`; this endpoint
 * lets the retry dashboard's worker advance recovery without evaluating
 * campaign schedules. Each pass is bounded, so it cannot outlive the function.
 *
 * Security: requires a valid HMAC webhook signature with timestamp tolerance
 * and replay protection. Unsigned or replayed requests are rejected.
 */
export const POST = withRouteErrorHandling('POST /api/webhooks/recovery', async (request: NextRequest) => {
  const rawBody = await request.clone().text();
  const signatureError = await verifyIncomingWebhookRequest(request, rawBody);
  if (signatureError) return signatureError;

  const result = await runWebhookRecoveryPass();
  return successResponse({ ...result, metrics: getWebhookRecovery().metrics() });
});
