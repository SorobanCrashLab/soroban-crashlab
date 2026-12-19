import { getWebhookRecovery, type WebhookRecoveryTickResult } from '@/lib/webhook-recovery';
import { applyRecoveryResult } from '../../webhook-retry-dashboard-utils';
import { getDeliveryHistoryStore, updateDeliveryHistoryStore } from './history/route';
import { jsonError } from '@/lib/route-handler';
import { getWebhookSigningSecrets, verifyWebhookSignatureSync } from '@/lib/webhook-hmac';

const DEFAULT_TOLERANCE_SECONDS = 300;
const SEEN_MAX = 10_000;

// In-memory replay cache: signature -> expiry epoch ms. Bounded by TTL cleanup.
const seenSignatures = new Map<string, number>();

function cleanupSeen(nowMs: number): void {
  if (seenSignatures.size <= SEEN_MAX) {
    for (const [sig, exp] of seenSignatures) {
      if (exp <= nowMs) seenSignatures.delete(sig);
    }
    return;
  }
  for (const [sig, exp] of seenSignatures) {
    if (exp <= nowMs) seenSignatures.delete(sig);
    if (seenSignatures.size <= SEEN_MAX) break;
  }
  // Hard cap: drop oldest-insertion entries if still too large.
  while (seenSignatures.size > SEEN_MAX) {
    const first = seenSignatures.keys().next().value;
    if (!first) break;
    seenSignatures.delete(first);
  }
}

export function resetWebhookReplayCacheForTests(): void {
  seenSignatures.clear();
}

function getSignatureHeader(request: Request): string | null {
  return (
    request.headers.get('x-crashlab-signature') ||
    request.headers.get('x-webhook-signature')
  );
}

function getTimestampHeader(request: Request): string | undefined {
  const v = request.headers.get('x-crashlab-timestamp') || request.headers.get('x-webhook-timestamp');
  return v ?? undefined;
}

/**
 * Verifies an incoming webhook request signature (HMAC SHA-256) with timestamp
 * tolerance and replay protection. Returns a Response error when invalid, or
 * null when the request is verified.
 */
export async function verifyIncomingWebhookRequest(
  request: Request,
  rawBody: string,
  opts?: { toleranceSeconds?: number; secrets?: readonly string[] },
): Promise<Response | null> {
  const signature = getSignatureHeader(request);
  if (!signature) {
    return jsonError('Missing webhook signature.', 401);
  }

  const secrets = opts?.secrets ?? getWebhookSigningSecrets();
  if (secrets.length === 0) {
    return jsonError('Webhook signature verification is not configured.', 503);
  }

  const toleranceSeconds = opts?.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const timestampHeader = getTimestampHeader(request);

  const ok = verifyWebhookSignatureSync(rawBody, signature, secrets, toleranceSeconds, timestampHeader);
  if (!ok) {
    return jsonError('Invalid or expired webhook signature.', 401);
  }

  // Replay protection: reject a signature we've already accepted within the tolerance window.
  const nowMs = Date.now();
  cleanupSeen(nowMs);
  const existing = seenSignatures.get(signature);
  if (existing && existing > nowMs) {
    return jsonError('Replay detected for webhook signature.', 409);
  }

  seenSignatures.set(signature, nowMs + toleranceSeconds * 1000);
  return null;
}

/**
 * One webhook-recovery pass (#1635): runs due retry jobs and drains the
 * dead-letter queue, then folds the outcomes into the delivery history the
 * retry dashboard reads. Shared by the schedules tick and the dashboard's
 * own recovery endpoint so both drive exactly the same loop.
 */
export async function runWebhookRecoveryPass(): Promise<WebhookRecoveryTickResult> {
  const result = await getWebhookRecovery().runTick();
  updateDeliveryHistoryStore(applyRecoveryResult(getDeliveryHistoryStore(), result));
  return result;
}
