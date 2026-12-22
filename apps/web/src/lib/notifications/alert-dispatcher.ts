/**
 * Alert dispatcher (#1892, #2541): dedup, ack/resolve lifecycle and escalation.
 *
 * Producers (nightly escalation, SLO burn) call `ingest`. The policy decides
 * the route; the dispatcher owns everything after that:
 *
 *  - dedup: an identical alert inside the route's window updates the open
 *    incident instead of opening another one;
 *  - lifecycle: triggered → acknowledged → resolved, from either side. A
 *    dashboard ack/resolve is pushed to the channels; a PagerDuty ack/resolve
 *    arrives through `applyRemoteStatus` and is not echoed back to PagerDuty;
 *  - escalation: `tick` fires the route's escalation steps for incidents still
 *    unacknowledged past the ack SLA, and releases notifications held by quiet
 *    hours once they end;
 *  - auto-resolve: `clear` resolves the open incident for a condition that has
 *    recovered, with a recovery note.
 *
 * Delivery uses bounded exponential backoff with jitter. Failures after the
 * retry budget land in a dead-letter queue for operator inspection/replay.
 *
 * The clock and the transport are injected, so every timing rule is testable
 * without waiting and without network.
 */

import {
  resolveRoute,
  isWithinQuietHours,
  type AlertChannel,
  type AlertEvent,
  type AlertPolicy,
  type AlertSeverity,
} from './alert-policy';

export type IncidentStatus = 'triggered' | 'acknowledged' | 'resolved';
export type LifecycleAction = 'trigger' | 'escalate' | 'acknowledge' | 'resolve';
export type LifecycleOrigin = 'dashboard' | 'pagerduty' | 'auto';

export interface Incident {
  id: string;
  dedupKey: string;
  routeId: string;
  source: string;
  severity: AlertSeverity;
  fingerprint: string;
  summary: string;
  status: IncidentStatus;
  occurrences: number;
  createdAt: string;
  lastSeenAt: string;
  /** Null while quiet hours hold the first notification. */
  notifiedAt: string | null;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
  /** Number of escalation steps already fired. */
  escalationLevel: number;
}

export interface AlertNotification {
  channel: AlertChannel;
  action: LifecycleAction;
  incident: Incident;
}

/** One method, one notification. Real and stub transports implement this. */
export interface AlertTransport {
  send(notification: AlertNotification): Promise<void>;
}

export interface IngestResult {
  incident: Incident;
  outcome: 'created' | 'deduplicated';
}

export interface DeadLetterEntry {
  id: string;
  notification: AlertNotification;
  dedupeKey: string;
  attempts: number;
  lastError: string;
  failedAt: string;
}

export interface AlertDispatcherOptions {
  policy: AlertPolicy;
  transport: AlertTransport;
  now?: () => Date;
  idFactory?: () => string;
  maxDeliveryAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface DeliverySuppressionEntry {
  dedupeKey: string;
  channel: AlertChannel;
  action: LifecycleAction;
  incidentId: string;
  reason: 'already-delivered' | 'already-in-flight';
  suppressedAt: string;
}

const MINUTE_MS = 60_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AlertDispatcher {
  private readonly incidents = new Map<string, Incident>();
  private readonly policy: AlertPolicy;
  private readonly transport: AlertTransport;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly maxDeliveryAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly dlq: DeadLetterEntry[] = [];
  private readonly deliveredKeys = new Set<string>();
  private readonly ingestInFlight = new Map<string, Promise<IngestResult>>();
  private readonly deliveryInFlight = new Map<string, Promise<boolean>>();
  private readonly suppressionAuditEntries: DeliverySuppressionEntry[] = [];

  constructor(options: AlertDispatcherOptions) {
    this.policy = options.policy;
    this.transport = options.transport;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => `inc_${crypto.randomUUID()}`);
    this.maxDeliveryAttempts = options.maxDeliveryAttempts ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 25;
    this.maxBackoffMs = options.maxBackoffMs ?? 1000;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  async ingest(event: AlertEvent): Promise<IngestResult> {
    const now = this.now();
    const decision = resolveRoute(this.policy, event, now);
    const pending = this.ingestInFlight.get(decision.dedupKey);
    if (pending) {
      await pending;
      return this.processIngest(event, this.now(), resolveRoute(this.policy, event, this.now()));
    }

    const work = this.processIngest(event, now, decision);
    this.ingestInFlight.set(decision.dedupKey, work);
    try {
      return await work;
    } finally {
      if (this.ingestInFlight.get(decision.dedupKey) === work) {
        this.ingestInFlight.delete(decision.dedupKey);
      }
    }
  }

  private async processIngest(
    event: AlertEvent,
    now: Date,
    decision: ReturnType<typeof resolveRoute>,
  ): Promise<IngestResult> {
    const open = this.findOpen(decision.dedupKey);
    if (open && now.getTime() - Date.parse(open.lastSeenAt) < decision.dedupWindowMinutes * MINUTE_MS) {
      open.occurrences += 1;
      open.lastSeenAt = now.toISOString();
      for (const channel of new Set(decision.route.channels)) {
        this.auditSuppression(
          { channel, action: 'trigger', incident: { ...open } },
          decision.dedupKey,
          'already-delivered',
        );
      }
      return { incident: { ...open }, outcome: 'deduplicated' };
    }

    const incident: Incident = {
      id: this.idFactory(),
      dedupKey: decision.dedupKey,
      routeId: decision.route.id,
      source: event.source,
      severity: event.severity,
      fingerprint: event.fingerprint,
      summary: event.summary,
      status: 'triggered',
      occurrences: 1,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      notifiedAt: decision.held ? null : now.toISOString(),
      escalationLevel: 0,
    };
    this.incidents.set(incident.id, incident);

    if (!decision.held) await this.notify(decision.route.channels, 'trigger', incident);
    return { incident: { ...incident }, outcome: 'created' };
  }

  /** Dashboard (or other local) acknowledgement; propagated to the channels. */
  async acknowledge(id: string, actor: string): Promise<Incident> {
    return this.transition(id, 'acknowledged', actor, 'dashboard');
  }

  /** Dashboard resolution; propagated to the channels. */
  async resolve(id: string, actor: string, note?: string): Promise<Incident> {
    return this.transition(id, 'resolved', actor, 'dashboard', note);
  }

  /**
   * Status reported by PagerDuty (webhook). Reflected locally, then announced
   * on the route's non-PagerDuty channels — never echoed back to PagerDuty.
   */
  async applyRemoteStatus(dedupKey: string, status: 'acknowledged' | 'resolved', actor: string): Promise<Incident | null> {
    const open = this.findOpen(dedupKey);
    if (!open) return null;
    return this.transition(open.id, status, actor, 'pagerduty');
  }

  /** The condition behind `dedupKey` has recovered: auto-resolve with a note. */
  async clear(dedupKey: string, recoveryNote: string): Promise<Incident | null> {
    const open = this.findOpen(dedupKey);
    if (!open) return null;
    return this.transition(open.id, 'resolved', 'system', 'auto', `Recovered: ${recoveryNote}`);
  }

  /**
   * Periodic driver. Releases notifications held by quiet hours once they end
   * and fires escalation steps for incidents unacknowledged past the SLA.
   * Returns the notifications sent, for the caller's log.
   */
  async tick(): Promise<AlertNotification[]> {
    const now = this.now();
    const sent: AlertNotification[] = [];

    for (const incident of this.incidents.values()) {
      if (incident.status !== 'triggered') continue;
      const route = this.route(incident.routeId);

      if (incident.notifiedAt === null) {
        if (isWithinQuietHours(this.policy, now)) continue;
        incident.notifiedAt = now.toISOString();
        sent.push(...(await this.notify(route.channels, 'trigger', incident)));
        continue;
      }

      const elapsedMinutes = (now.getTime() - Date.parse(incident.notifiedAt)) / MINUTE_MS;
      while (incident.escalationLevel < route.escalation.length) {
        const step = route.escalation[incident.escalationLevel];
        if (elapsedMinutes < step.afterMinutes) break;
        incident.escalationLevel += 1;
        sent.push(...(await this.notify(step.channels, 'escalate', incident)));
      }
    }

    return sent;
  }

  /** Whether an incident is unacknowledged past its route's ack SLA. */
  isSlaBreached(incident: Incident): boolean {
    if (incident.status !== 'triggered' || incident.notifiedAt === null) return false;
    const route = this.route(incident.routeId);
    const sla = route.ackSlaMinutes ?? this.policy.defaults.ackSlaMinutes;
    return this.now().getTime() - Date.parse(incident.notifiedAt) >= sla * MINUTE_MS;
  }

  get(id: string): Incident | undefined {
    const incident = this.incidents.get(id);
    return incident ? { ...incident } : undefined;
  }

  list(): Incident[] {
    return [...this.incidents.values()]
      .map((incident) => ({ ...incident }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  deadLetters(): DeadLetterEntry[] {
    return this.dlq.map((entry) => ({ ...entry, notification: { ...entry.notification, incident: { ...entry.notification.incident } } }));
  }

  suppressionAudit(): DeliverySuppressionEntry[] {
    return this.suppressionAuditEntries.map((entry) => ({ ...entry }));
  }

  async replayDeadLetter(deadLetterId: string): Promise<boolean> {
    const index = this.dlq.findIndex((entry) => entry.id === deadLetterId);
    if (index === -1) return false;
    const entry = this.dlq[index];
    // Allow explicit operator replay by clearing the delivered marker for this key.
    this.deliveredKeys.delete(entry.dedupeKey);
    const delivered = await this.deliver(entry.notification, entry.dedupeKey);
    if (delivered) {
      this.dlq.splice(index, 1);
      return true;
    }
    return false;
  }

  private dedupeKey(notification: AlertNotification): string {
    return [
      notification.incident.id,
      notification.channel,
      notification.action,
      notification.incident.status,
      notification.incident.escalationLevel,
      notification.incident.occurrences,
    ].join(':');
  }

  private findOpen(dedupKey: string): Incident | undefined {
    for (const incident of this.incidents.values()) {
      if (incident.dedupKey === dedupKey && incident.status !== 'resolved') return incident;
    }
    return undefined;
  }

  private route(routeId: string) {
    const route = this.policy.routes.find((candidate) => candidate.id === routeId);
    if (!route) throw new Error(`Route ${routeId} no longer exists in the policy`);
    return route;
  }

  private async transition(
    id: string,
    status: 'acknowledged' | 'resolved',
    actor: string,
    origin: LifecycleOrigin,
    note?: string,
  ): Promise<Incident> {
    const incident = this.incidents.get(id);
    if (!incident) throw new Error(`Unknown incident ${id}`);
    if (incident.status === 'resolved') return { ...incident };
    if (incident.status === status) return { ...incident };

    const at = this.now().toISOString();
    incident.status = status;
    if (status === 'acknowledged') {
      incident.acknowledgedAt = at;
      incident.acknowledgedBy = actor;
    } else {
      incident.resolvedAt = at;
      incident.resolvedBy = actor;
      if (note) incident.resolutionNote = note;
    }

    // Nothing was sent while held, so there is nothing to follow up on.
    if (incident.notifiedAt !== null) {
      const channels = this.route(incident.routeId).channels.filter(
        (channel) => !(origin === 'pagerduty' && channel === 'pagerduty'),
      );
      await this.notify(channels, status === 'acknowledged' ? 'acknowledge' : 'resolve', incident);
    }
    return { ...incident };
  }

  private async notify(
    channels: readonly AlertChannel[],
    action: LifecycleAction,
    incident: Incident,
  ): Promise<AlertNotification[]> {
    const sent: AlertNotification[] = [];
    for (const channel of new Set(channels)) {
      const notification = { channel, action, incident: { ...incident } };
      const dedupeKey = this.dedupeKey(notification);
      if (this.deliveredKeys.has(dedupeKey)) {
        this.auditSuppression(notification, dedupeKey, 'already-delivered');
        continue;
      }
      const delivered = await this.deliver(notification, dedupeKey);
      if (delivered) sent.push(notification);
    }
    return sent;
  }

  private async deliver(notification: AlertNotification, dedupeKey: string): Promise<boolean> {
    if (this.deliveredKeys.has(dedupeKey)) {
      this.auditSuppression(notification, dedupeKey, 'already-delivered');
      return false;
    }

    const pending = this.deliveryInFlight.get(dedupeKey);
    if (pending) {
      this.auditSuppression(notification, dedupeKey, 'already-in-flight');
      return pending.then(() => false);
    }

    const work = this.deliverOnce(notification, dedupeKey);
    this.deliveryInFlight.set(dedupeKey, work);
    try {
      return await work;
    } finally {
      if (this.deliveryInFlight.get(dedupeKey) === work) {
        this.deliveryInFlight.delete(dedupeKey);
      }
    }
  }

  private async deliverOnce(notification: AlertNotification, dedupeKey: string): Promise<boolean> {
    let lastError = 'unknown delivery error';
    for (let attempt = 1; attempt <= this.maxDeliveryAttempts; attempt++) {
      try {
        await this.transport.send({ ...notification, incident: { ...notification.incident } });
        this.deliveredKeys.add(dedupeKey);
        return true;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt < this.maxDeliveryAttempts) {
          const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (attempt - 1));
          const jitter = Math.floor(this.random() * Math.max(1, backoff));
          await this.sleep(backoff + jitter);
        }
      }
    }

    const existing = this.dlq.find((entry) => entry.dedupeKey === dedupeKey);
    if (existing) {
      existing.attempts = this.maxDeliveryAttempts;
      existing.lastError = lastError;
      existing.failedAt = this.now().toISOString();
      existing.notification = { ...notification, incident: { ...notification.incident } };
    } else {
      this.dlq.push({
        id: `dlq_${notification.incident.id}_${notification.channel}_${notification.action}`,
        notification: { ...notification, incident: { ...notification.incident } },
        dedupeKey,
        attempts: this.maxDeliveryAttempts,
        lastError,
        failedAt: this.now().toISOString(),
      });
    }
    console.warn(`[alert-dispatcher] ${notification.channel} ${notification.action} dead-lettered for ${notification.incident.id}: ${lastError}`);
    return false;
  }

  private auditSuppression(
    notification: AlertNotification,
    dedupeKey: string,
    reason: DeliverySuppressionEntry['reason'],
  ): void {
    this.suppressionAuditEntries.push({
      dedupeKey,
      channel: notification.channel,
      action: notification.action,
      incidentId: notification.incident.id,
      reason,
      suppressedAt: this.now().toISOString(),
    });
  }
}
