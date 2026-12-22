/**
 * Shared session revocation list (#2524).
 *
 * Logout must take effect on every instance at once, not when some instance's
 * view of the session happens to expire. Deleting the session record is not
 * enough on its own: revocation would be only the *absence* of a record, so a
 * lagging write that re-creates the record (a concurrent activity refresh, a
 * replica that missed the delete) brings the session back to life.
 *
 * Revocation is therefore an explicit tombstone in the same shared record
 * store the sessions live in (Upstash KV in every non-test deployment, see
 * `server-session.ts`). `verifyServerSession` consults it on every request.
 *
 *  - TTL: a tombstone only has to outlive the session it revokes, so it
 *    expires with the session's remaining absolute lifetime. The list stays
 *    bounded by the number of sessions revoked in the last 12 hours.
 *  - Fail closed: a read error is raised, never treated as "not revoked", and
 *    a write error aborts logout before the session record is touched.
 *
 * Edge-safe on purpose: `rbac.ts` reaches this module from the proxy, so it
 * uses only the record driver and Web Crypto.
 */

import type { RecordDriver } from '@/lib/storage/record-driver';

const REVOKED_KEY_PREFIX = 'auth:session-revoked:';

/** Never write a tombstone that could lapse before the request that read it. */
const MIN_TOMBSTONE_TTL_SECONDS = 60;

export type SessionRevocationReason = 'logout' | 'rotation';

export interface SessionRevocation {
  reason: SessionRevocationReason;
  revokedAt: number;
}

/**
 * Tombstone key for a session record key. Session record keys are already
 * `auth:session:<sha256(id)>`; reusing that digest keeps the raw id out of
 * the store while keeping both entries addressable from the cookie alone.
 */
export function revocationKey(sessionRecordKey: string): string {
  return `${REVOKED_KEY_PREFIX}${sessionRecordKey.slice(sessionRecordKey.lastIndexOf(':') + 1)}`;
}

/** A short, non-secret handle for a session, safe to write to the audit log. */
export function sessionReference(sessionRecordKey: string): string {
  return sessionRecordKey.slice(sessionRecordKey.lastIndexOf(':') + 1, sessionRecordKey.lastIndexOf(':') + 17);
}

/** Writes the tombstone. Throws when the store cannot record it. */
export async function recordSessionRevocation(
  driver: RecordDriver,
  sessionRecordKey: string,
  reason: SessionRevocationReason,
  remainingLifetimeSeconds: number,
  nowMs: number,
): Promise<void> {
  const ttl = Math.max(MIN_TOMBSTONE_TTL_SECONDS, Math.ceil(remainingLifetimeSeconds));
  const revocation: SessionRevocation = { reason, revokedAt: nowMs };
  await driver.putRecord(revocationKey(sessionRecordKey), JSON.stringify(revocation), ttl);
}

/**
 * True when the session is on the revocation list. Store errors propagate:
 * callers must treat them as "not authenticated", never as "not revoked".
 */
export async function isSessionRevoked(driver: RecordDriver, sessionRecordKey: string): Promise<boolean> {
  return (await driver.getRecord(revocationKey(sessionRecordKey))) !== null;
}
