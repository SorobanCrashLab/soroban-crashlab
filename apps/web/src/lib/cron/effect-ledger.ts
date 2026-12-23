/**
 * Effect deduplication for scheduled jobs (#2525).
 *
 * The scheduler lease (`lock.ts`) keeps ticks from running side by side, but
 * a lease can lapse while its holder is still working, and an instance can
 * evaluate a tick against a stale snapshot. Either way the same cron slot can
 * be computed twice. What must not happen twice is the effect.
 *
 * Every effect is therefore keyed (a scheduled run's key is
 * `schedule:<id>:<slot-epoch-ms>`) and claimed in the shared record store with
 * an atomic put-if-absent before it is applied. The first claim wins across
 * every instance; later claims for the same key are reported as duplicates
 * and their effect is dropped.
 *
 * Claims are at-most-once: the claim is written before the effect is applied,
 * so a crash between the two loses that slot's run rather than doubling it.
 */

import { selectRecordDriver, type RecordDriver } from '@/lib/storage/record-driver';

const EFFECT_KEY_PREFIX = 'cron:effect:';

/**
 * How long a claim is remembered. It only has to outlive the window in which
 * the same slot could be re-evaluated (a stale snapshot, a lapsed lease), which
 * is minutes; a week leaves wide margin without unbounded growth.
 */
export const EFFECT_CLAIM_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface EffectLedger {
  /** True exactly once per key: the caller owns the effect and must apply it. */
  claim(effectKey: string, owner: string): Promise<boolean>;
}

export function createEffectLedger(
  driver: RecordDriver | (() => RecordDriver) = () => selectRecordDriver(),
  ttlSeconds: number = EFFECT_CLAIM_TTL_SECONDS,
): EffectLedger {
  const resolve = typeof driver === 'function' ? driver : () => driver;
  return {
    claim(effectKey, owner) {
      return resolve().putRecordIfAbsent(
        `${EFFECT_KEY_PREFIX}${effectKey}`,
        JSON.stringify({ owner, claimedAt: new Date().toISOString() }),
        ttlSeconds,
      );
    },
  };
}

export interface ClaimedEffects<T> {
  /** Effects this caller claimed and must apply. */
  claimed: T[];
  /** Effects another execution already claimed; never applied here. */
  duplicates: T[];
}

/** Claims each item's key in order; partitions into owned and duplicate effects. */
export async function claimEffects<T>(
  ledger: EffectLedger,
  items: readonly T[],
  keyOf: (item: T) => string,
  owner: string,
): Promise<ClaimedEffects<T>> {
  const claimed: T[] = [];
  const duplicates: T[] = [];
  for (const item of items) {
    if (await ledger.claim(keyOf(item), owner)) claimed.push(item);
    else duplicates.push(item);
  }
  return { claimed, duplicates };
}
