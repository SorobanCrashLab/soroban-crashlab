/**
 * Distributed scheduler leases (#2525).
 *
 * A lease is a record in the shared record store (Upstash KV when configured,
 * so every instance sees the same lease) created with an atomic
 * put-if-absent and a TTL:
 *
 *  - Exclusive: exactly one caller across all instances acquires a lease.
 *  - Expires safely: a holder that crashes or stalls loses the lease after
 *    the TTL, and the store, not the holder, enforces that.
 *  - Owned: each acquisition stores a fresh random token, and release is a
 *    compare-and-delete on that token. A holder whose lease already expired
 *    cannot release the lease its successor now holds.
 *
 * A lease bounds concurrency; it is not, on its own, a guarantee that an
 * effect happens once (a holder can outlive its TTL). Effects are deduplicated
 * separately by idempotency key; see `effect-ledger.ts`.
 */

import { InMemoryRecordDriver, selectRecordDriver, type RecordDriver } from '@/lib/storage/record-driver';

export const LOCK_TTL_SECONDS = 60;
const LOCK_KEY_PREFIX = 'cron:lease:';

/**
 * The single lease every scheduler tick runs under. It is deliberately not
 * keyed by time slot: a slow tick must block the next slot's tick instead of
 * running alongside it.
 */
export const SCHEDULER_TICK_LEASE = 'scheduler:tick';

export interface CronLock {
  /** True when this caller now holds the lease. */
  acquire(lockId: string): Promise<boolean>;
  /** Releases the lease only if this lock still holds it. */
  release(lockId: string): Promise<void>;
  isLocked(lockId: string): Promise<boolean>;
}

export interface CronLockOptions {
  ttlSeconds?: number;
}

function createLockKey(lockId: string): string {
  return `${LOCK_KEY_PREFIX}${lockId}`;
}

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Lease-backed lock over a record driver. Each `CronLock` value stands for
 * one scheduler instance: the tokens it holds are private to it.
 */
export function createCronLock(
  driver: RecordDriver | (() => RecordDriver),
  options: CronLockOptions = {},
): CronLock {
  const resolve = typeof driver === 'function' ? driver : () => driver;
  const ttlSeconds = options.ttlSeconds ?? LOCK_TTL_SECONDS;
  const held = new Map<string, string>();

  return {
    async acquire(lockId: string): Promise<boolean> {
      const token = randomToken();
      const value = JSON.stringify({ token, acquiredAt: new Date().toISOString(), ttlSeconds });
      const acquired = await resolve().putRecordIfAbsent(createLockKey(lockId), value, ttlSeconds);
      if (acquired) held.set(lockId, value);
      return acquired;
    },

    async release(lockId: string): Promise<void> {
      const value = held.get(lockId);
      if (value === undefined) return;
      held.delete(lockId);
      await resolve().deleteRecordIfValue(createLockKey(lockId), value);
    },

    async isLocked(lockId: string): Promise<boolean> {
      return (await resolve().getRecord(createLockKey(lockId))) !== null;
    },
  };
}

/** A lock over its own private store: single-process tests and tooling. */
export function createInMemoryCronLock(options: CronLockOptions = {}): CronLock {
  return createCronLock(new InMemoryRecordDriver(), options);
}

let globalLock: CronLock | null = null;

/**
 * The process's scheduler lock, over the shared record store. With Upstash KV
 * configured the lease is visible to every instance; without it the store is
 * the documented single-instance in-memory default.
 */
export function getCronLock(): CronLock {
  globalLock ??= createCronLock(() => selectRecordDriver());
  return globalLock;
}

/** Replaces the process lock. Pass `null` to return to the shared store. */
export function setCronLock(lock: CronLock | null): void {
  globalLock = lock;
}
