/**
 * Bidirectional CrashLab <-> PagerDuty incident sync (#2202).
 *
 * One CrashLab crash cluster maps to one PagerDuty incident through a dedup
 * key. The engine is transport-free: outbound changes produce PagerDuty Events
 * API v2 envelopes, inbound webhooks are normalised and applied to the same
 * store. State is monotonic — `resolved` is terminal — so a late `trigger` or
 * `acknowledge` can never reopen a closed incident.
 */

import {
  buildDedupKey,
  dedupKeyFromInbound,
  eventActionForStatus,
  mapPagerDutySeverityToCrashLab,
  mapSeverityToPagerDuty,
  urgencyForSeverity,
  type CrashLabSeverity,
  type InternalIncidentStatus,
} from './pagerdutySeverity';

export interface IncidentLink {
  dedupKey: string;
  runId: string;
  clusterId?: string;
  signature: string;
  incidentId?: string;
  status: InternalIncidentStatus;
  severity: CrashLabSeverity;
  htmlUrl?: string;
  updatedAt: string;
  lastSyncedFrom: 'crashlab' | 'pagerduty';
}

export interface IncidentSyncStore {
  get(dedupKey: string): IncidentLink | undefined;
  getByIncidentId(incidentId: string): IncidentLink | undefined;
  save(link: IncidentLink): void;
  all(): IncidentLink[];
}

export function createInMemoryIncidentSyncStore(seed: IncidentLink[] = []): IncidentSyncStore {
  const byKey = new Map<string, IncidentLink>();
  for (const link of seed) byKey.set(link.dedupKey, { ...link });
  return {
    get: (dedupKey) => byKey.get(dedupKey),
    getByIncidentId: (incidentId) =>
      Array.from(byKey.values()).find((link) => link.incidentId === incidentId),
    save: (link) => {
      byKey.set(link.dedupKey, { ...link });
    },
    all: () => Array.from(byKey.values()),
  };
}

export interface InternalCrashChange {
  runId: string;
  clusterId?: string;
  signature: string;
  summary: string;
  severity: CrashLabSeverity;
  crashType?: string;
  source?: string;
  status: InternalIncidentStatus;
  actor?: string;
  dashboardUrl?: string;
}

export interface PagerDutyEventEnvelope {
  routing_key?: string;
  event_action: 'trigger' | 'acknowledge' | 'resolve';
  dedup_key: string;
  payload?: {
    summary: string;
    source: string;
    severity: 'critical' | 'error' | 'warning' | 'info';
    timestamp?: string;
    custom_details?: Record<string, unknown>;
  };
}

export type OutboundSyncResult =
  | { applied: true; link: IncidentLink; event: PagerDutyEventEnvelope }
  | {
      applied: false;
      link: IncidentLink;
      reason: 'duplicate' | 'already-resolved' | 'not-linked';
    };

/**
 * Applies a CrashLab-side change and returns the PagerDuty event to send.
 * `routing_key` is deliberately omitted so callers can inject the integration
 * key at send time without persisting it in the store.
 */
export function syncInternalChange(
  store: IncidentSyncStore,
  change: InternalCrashChange,
  now: Date = new Date(),
): OutboundSyncResult {
  const dedupKey = buildDedupKey(change.runId, change.signature);
  const stored = store.get(dedupKey);
  const existing: IncidentLink =
    stored ??
    ({
      dedupKey,
      runId: change.runId,
      clusterId: change.clusterId,
      signature: change.signature,
      status: 'triggered',
      severity: change.severity,
      updatedAt: now.toISOString(),
      lastSyncedFrom: 'crashlab',
    } satisfies IncidentLink);

  if (stored) {
    // Resolved is terminal: later triggers/acks must not reopen the incident.
    if (stored.status === 'resolved' && change.status !== 'resolved') {
      return { applied: false, link: stored, reason: 'already-resolved' };
    }
    if (stored.status === change.status) {
      return { applied: false, link: stored, reason: 'duplicate' };
    }
  }

  const link: IncidentLink = {
    ...existing,
    clusterId: change.clusterId ?? existing.clusterId,
    severity: change.severity,
    status: change.status,
    updatedAt: now.toISOString(),
    lastSyncedFrom: 'crashlab',
  };
  store.save(link);

  const timestamp = now.toISOString();
  return {
    applied: true,
    link,
    event: {
      event_action: eventActionForStatus(change.status),
      dedup_key: dedupKey,
      payload: {
        summary: change.summary.slice(0, 1024),
        source: change.source ?? 'crashlab',
        severity: mapSeverityToPagerDuty(change.severity),
        timestamp,
        custom_details: {
          run_id: change.runId,
          ...(change.clusterId ? { cluster_id: change.clusterId } : {}),
          ...(change.crashType ? { crash_type: change.crashType } : {}),
          severity: change.severity,
          urgency: urgencyForSeverity(change.severity),
          ...(change.actor ? { actor: change.actor } : {}),
          ...(change.dashboardUrl ? { dashboard_url: change.dashboardUrl } : {}),
        },
      },
    },
  };
}

export interface NormalizedInboundIncident {
  eventId?: string;
  eventType: string;
  dedupKey: string;
  incidentId?: string;
  status: InternalIncidentStatus;
  severity?: CrashLabSeverity;
  summary?: string;
  htmlUrl?: string;
  agent?: string;
  occurredAt?: string;
}

const STATUS_BY_EVENT: Record<string, InternalIncidentStatus> = {
  'incident.triggered': 'triggered',
  'incident.acknowledged': 'acknowledged',
  'incident.resolved': 'resolved',
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * Normalises both the v3 envelope (`{ event: { event_type, data } }`) and the
 * legacy `{ messages: [...] }` shape. Unknown events are dropped rather than
 * guessed at.
 */
export function parsePagerDutyWebhook(payload: unknown): NormalizedInboundIncident[] {
  const root = asRecord(payload);
  if (!root) return [];
  const results: NormalizedInboundIncident[] = [];

  const v3 = asRecord(root.event);
  if (v3) {
    const eventType = str(v3.event_type);
    const data = asRecord(v3.data);
    const status = eventType ? STATUS_BY_EVENT[eventType] : undefined;
    if (eventType && data && status) {
      const incidentId = str(data.id);
      const dedupKey = dedupKeyFromInbound({ incidentKey: str(data.incident_key), incidentId });
      if (dedupKey) {
        results.push({
          eventId: str(v3.id),
          eventType,
          dedupKey,
          incidentId,
          status,
          severity: str(data.severity) ? mapPagerDutySeverityToCrashLab(str(data.severity)) : undefined,
          summary: str(data.title),
          htmlUrl: str(data.html_url),
          agent: str(asRecord(v3.agent)?.summary),
          occurredAt: str(v3.occurred_at),
        });
      }
    }
  }

  if (Array.isArray(root.messages)) {
    for (const raw of root.messages) {
      const message = asRecord(raw);
      if (!message) continue;
      const eventType = str(message.event);
      const status = eventType ? STATUS_BY_EVENT[eventType] : undefined;
      const incident = asRecord(message.incident);
      if (!eventType || !incident || !status) continue;
      const incidentId = str(incident.id);
      const dedupKey = dedupKeyFromInbound({
        incidentKey: str(incident.incident_key),
        incidentId,
      });
      if (!dedupKey) continue;
      results.push({
        eventId: str(message.id),
        eventType,
        dedupKey,
        incidentId,
        status,
        summary: str(incident.description) ?? str(incident.summary),
        htmlUrl: str(incident.html_url),
        agent: str(asRecord(message.agent)?.summary),
        occurredAt: str(message.created_at),
      });
    }
  }

  return results;
}

export type InboundApplyResult =
  | { applied: true; link: IncidentLink; previousStatus: InternalIncidentStatus }
  | { applied: false; reason: 'not-linked' | 'duplicate' | 'stale'; link?: IncidentLink };

/**
 * Applies one inbound event. `incident_key` must match a CrashLab dedup key;
 * incidents created directly in PagerDuty are not adopted implicitly, since
 * there is no run/signature pair to link them to.
 */
export function applyInboundPagerDutyEvent(
  store: IncidentSyncStore,
  event: NormalizedInboundIncident,
  now: Date = new Date(),
): InboundApplyResult {
  const existing = store.get(event.dedupKey);
  if (!existing) return { applied: false, reason: 'not-linked' };

  if (existing.status === event.status) {
    return { applied: false, reason: 'duplicate', link: existing };
  }
  // Resolved is terminal in both directions.
  if (existing.status === 'resolved') {
    return { applied: false, reason: 'stale', link: existing };
  }

  const link: IncidentLink = {
    ...existing,
    status: event.status,
    incidentId: event.incidentId ?? existing.incidentId,
    htmlUrl: event.htmlUrl ?? existing.htmlUrl,
    updatedAt: now.toISOString(),
    lastSyncedFrom: 'pagerduty',
  };
  store.save(link);
  return { applied: true, link, previousStatus: existing.status };
}

export interface PagerDutySyncSummary {
  created: number;
  acknowledged: number;
  resolved: number;
  ignored: number;
}

/** Convenience for the webhook route: normalise + apply a whole payload. */
export function applyPagerDutyWebhook(
  store: IncidentSyncStore,
  payload: unknown,
  now: Date = new Date(),
): { events: NormalizedInboundIncident[]; summary: PagerDutySyncSummary; results: InboundApplyResult[] } {
  const events = parsePagerDutyWebhook(payload);
  const summary: PagerDutySyncSummary = { created: 0, acknowledged: 0, resolved: 0, ignored: 0 };
  const results = events.map((event) => {
    const result = applyInboundPagerDutyEvent(store, event, now);
    if (!result.applied) {
      summary.ignored += 1;
    } else if (result.link.status === 'triggered') {
      summary.created += 1;
    } else if (result.link.status === 'acknowledged') {
      summary.acknowledged += 1;
    } else {
      summary.resolved += 1;
    }
    return result;
  });
  return { events, summary, results };
}
