/**
 * Required idempotency for mutating routes with stored outcomes (#2575).
 *
 * Wrap a mutating handler: the Idempotency-Key header is required, the first
 * outcome (status + JSON body) is stored with expiry, and retries replay it
 * verbatim with `Idempotent-Replayed: true` instead of re-running the handler.
 * Concurrent duplicates are coalesced onto one execution.
 */
import { NextResponse } from 'next/server';
import { InflightRegistry } from './inflight-registry';
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_REPLAYED_HEADER, parseIdempotencyKey } from './idempotency-key';
import { serializeError } from './api-envelope';
import {
  buildIdempotencyRecord,
  fingerprintPayload,
  selectIdempotencyStore,
  type IdempotencyStore,
} from './storage/idempotency-store';

interface StoredOutcome { status: number; body: unknown }
const inflight = new InflightRegistry();

function fail(status: number, code: string, message: string): Response {
  return NextResponse.json(serializeError(message, status, code), { status });
}

export async function withRequiredIdempotency(
  request: Request,
  scope: string,
  handler: () => Promise<Response>,
  opts: { store?: IdempotencyStore; payload?: unknown; ttlSeconds?: number } = {},
): Promise<Response> {
  const parsed = parseIdempotencyKey(request.headers.get(IDEMPOTENCY_KEY_HEADER));
  if (!parsed.ok) return fail(400, 'IDEMPOTENCY_KEY_INVALID', parsed.error);
  if (parsed.key === null) {
    return fail(400, 'IDEMPOTENCY_KEY_REQUIRED', `${IDEMPOTENCY_KEY_HEADER} header is required.`);
  }
  const key = parsed.key;
  const store = opts.store ?? selectIdempotencyStore();
  const payload = opts.payload ?? (await request.clone().text().catch(() => ''));
  const fingerprint = fingerprintPayload(payload);

  const replay = (rec: { fingerprint: string; response: unknown }): Response => {
    if (rec.fingerprint !== fingerprint) {
      return fail(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request payload.');
    }
    const out = rec.response as StoredOutcome;
    return NextResponse.json(out.body, { status: out.status, headers: { [IDEMPOTENT_REPLAYED_HEADER]: 'true' } });
  };

  const existing = await store.get<StoredOutcome>(scope, key);
  if (existing) return replay(existing);

  // Concurrent duplicates share one execution; each gets its own Response.
  const outcomeKey = `${scope}:${key}`;
  const outcome = await inflight.run(outcomeKey, async () => {
    const again = await store.get<StoredOutcome>(scope, key);
    if (again) return { replayed: again };
    const res = await handler();
    const body = await res.clone().json().catch(() => null);
    // Only successful outcomes are stored so a failed attempt can be retried.
    if (res.status < 400) {
      const rec = buildIdempotencyRecord<StoredOutcome>({
        scope, key, payload, resourceId: key,
        response: { status: res.status, body }, ttlSeconds: opts.ttlSeconds,
      });
      await store.putIfAbsent(rec);
    }
    return { fresh: { status: res.status, body } };
  });

  if ('replayed' in outcome && outcome.replayed) return replay(outcome.replayed);
  const fresh = (outcome as { fresh: StoredOutcome }).fresh;
  // Duplicates that coalesced onto the first execution observe it as a replay.
  return NextResponse.json(fresh.body, { status: fresh.status });
}
