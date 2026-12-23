import { NextRequest } from 'next/server';
import { successResponse, errorResponse, status } from '@/lib/api-response-utils';
import { readJsonBody, withRouteErrorHandling } from '@/lib/route-handler';
import { DEFAULT_SCHEDULE_CLASS, evaluateTick } from '@/lib/cron';
import { readSchedulingWindows } from '@/lib/capacity/windows';
import { scheduledCampaignIdempotencyKey } from '@/lib/idempotency-key';
import { getSchedulerState, setSchedulerState } from '../_store';
import { getCronLock, SCHEDULER_TICK_LEASE } from '@/lib/cron/lock';
import { claimEffects, createEffectLedger } from '@/lib/cron/effect-ledger';
import { applyMisfirePolicies, recordExecutionLedgerEntry } from '@/lib/cron/ledger';

/** Scheduled-run claims live in the shared record store, keyed per cron slot (#2525). */
const effects = createEffectLedger();

function verifyCronAuth(request: NextRequest): boolean {
  const CRON_SECRET = process.env.CRASHLAB_CRON_SECRET;
  if (!CRON_SECRET) {
    console.warn('CRASHLAB_CRON_SECRET not set - cron endpoint unprotected');
    return true; // Allow in development if not configured
  }

  const authHeader = request.headers.get('authorization');
  if (!authHeader) return false;

  const [scheme, token] = authHeader.split(' ');
  if (scheme.toLowerCase() !== 'bearer') return false;

  return token === CRON_SECRET;
}

function generateTickSlotKey(now: Date): string {
  // Generate a slot key based on minute-granularity timestamp
  const minuteSlot = Math.floor(now.getTime() / 60_000);
  return `tick:${minuteSlot}`;
}

export const POST = withRouteErrorHandling(
  'POST /api/schedules/tick',
  async (request: NextRequest) => {
    // 1. Authentication
    if (!verifyCronAuth(request)) {
      return errorResponse('Unauthorized', status.unauthorized);
    }

    // 2. Parse optional time override
    let now = new Date();
    const parsedBody = await readJsonBody(request);
    if (!('error' in parsedBody) && parsedBody.body && typeof parsedBody.body === 'object') {
      const raw = (parsedBody.body as Record<string, unknown>).now;
      if (typeof raw === 'string') {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) now = parsed;
      }
    }

    // 3. Distributed lease (#2525): one tick at a time across every instance.
    // The lease is not per slot, so a slow tick blocks the next slot's tick
    // instead of overlapping it; it expires on its own if the holder dies.
    const lock = getCronLock();
    const slotKey = generateTickSlotKey(now);
    const lockAcquired = await lock.acquire(SCHEDULER_TICK_LEASE);

    if (!lockAcquired) {
      return errorResponse('Another tick is in progress', status.conflict);
    }

    try {
      // 4. Idempotency: check if this slot was already processed
      const state = getSchedulerState();
      const slotKeyNormalized = slotKey.replace(':', '_');
      const alreadyProcessed = state.history.some(
        (run) => run.id === `tick-${slotKeyNormalized}` || run.scheduledFor === now.toISOString(),
      );

      if (alreadyProcessed) {
        return successResponse({
          created: [],
          schedules: state.schedules,
          history: state.history,
          evaluatedAt: now.toISOString(),
          idempotent: true,
        });
      }

      // 5. Recovery: apply misfire policies for windows missed while scheduler was down
      const recovery = applyMisfirePolicies({
        schedules: state.schedules,
        history: state.history,
        now,
        windows: readSchedulingWindows().windows,
      });

      // 6. Evaluate tick
      const outcome = evaluateTick({
        schedules: recovery.schedules,
        history: recovery.history,
        now,
        windows: readSchedulingWindows().windows,
      });

      // 7. Effect deduplication (#2525): claim each run's idempotency key in
      // the shared store before applying it. A run another execution already
      // claimed (lapsed lease, stale snapshot) is dropped, never re-applied.
      const { claimed, duplicates } = await claimEffects(
        effects,
        outcome.created,
        (run) => run.idempotencyKey,
        `tick:${slotKey}`,
      );

      // 8. Record ledger entries for each created/deferred/skipped execution
      const ledgerHistory = [...recovery.history, ...claimed];
      let ledger = state.ledger;
      for (const created of claimed) {
        ledger = recordExecutionLedgerEntry(ledger, {
          scheduleId: created.scheduleId,
          scheduleName: created.scheduleName,
          plannedFor: created.scheduledFor,
          runId: created.id,
          outcome: 'success',
          startedAt: created.executedAt,
          finishedAt: created.executedAt,
        });
      }
      for (const deferred of outcome.deferred) {
        const deferredAt = deferred.executedAt ?? now.toISOString();
        ledger = recordExecutionLedgerEntry(ledger, {
          scheduleId: deferred.scheduleId,
          scheduleName: deferred.scheduleName ?? deferred.scheduleId,
          plannedFor: deferred.scheduledFor ?? now.toISOString(),
          runId: deferred.id ?? `deferred-${deferred.scheduleId}-${now.getTime()}`,
          outcome: 'skipped_overlap',
          startedAt: deferredAt,
          finishedAt: deferredAt,
        });
      }

      // 9. Record tick execution for idempotency
      const tickRecord = {
        id: `tick-${slotKeyNormalized}`,
        scheduleId: 'system',
        scheduleName: 'Tick Evaluation',
        cron: '* * * * *',
        scheduledFor: now.toISOString(),
        executedAt: new Date().toISOString(),
        status: 'scheduled' as const,
        tickCount: claimed.length,
        caughtUp: false,
        tags: ['system:tick'],
        idempotencyKey: scheduledCampaignIdempotencyKey('system', now.toISOString()),
        campaignClass: DEFAULT_SCHEDULE_CLASS,
      };

      setSchedulerState({
        ...state,
        schedules: outcome.schedules,
        history: [...ledgerHistory, tickRecord],
        ledger,
      });

      return successResponse({
        created: claimed,
        duplicates,
        deferred: outcome.deferred,
        schedules: outcome.schedules,
        history: [...ledgerHistory, tickRecord],
        misfires: recovery.misfires,
        evaluatedAt: now.toISOString(),
      });
    } finally {
      // 10. Release only our own lease; a no-op if it already lapsed.
      await lock.release(SCHEDULER_TICK_LEASE);
    }
  },
);

