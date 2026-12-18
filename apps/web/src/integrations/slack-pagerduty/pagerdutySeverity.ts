/**
 * PagerDuty severity mapping and dedup keys (#2202).
 *
 * CrashLab has five severities; PagerDuty has four. The mapping is lossy in
 * one direction by design (`medium` -> `warning`, `low`/`info` -> `info`), so
 * round-trips are only guaranteed for critical/high.
 */

import { createHash } from 'node:crypto';

export type CrashLabSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type PagerDutySeverity = 'critical' | 'error' | 'warning' | 'info';
export type InternalIncidentStatus = 'triggered' | 'acknowledged' | 'resolved';
export type PagerDutyEventAction = 'trigger' | 'acknowledge' | 'resolve';

export function mapSeverityToPagerDuty(severity: CrashLabSeverity | undefined): PagerDutySeverity {
  switch (severity) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'error';
    case 'medium':
      return 'warning';
    case 'low':
    case 'info':
    case undefined:
    default:
      return 'info';
  }
}

export function mapPagerDutySeverityToCrashLab(severity: string | undefined): CrashLabSeverity {
  switch ((severity ?? '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'error':
      return 'high';
    case 'warning':
      return 'medium';
    case 'info':
    default:
      return 'info';
  }
}

/** PagerDuty's urgency is derived from severity, not stored separately. */
export function urgencyForSeverity(severity: CrashLabSeverity | undefined): 'high' | 'low' {
  return severity === 'critical' || severity === 'high' ? 'high' : 'low';
}

export function eventActionForStatus(status: InternalIncidentStatus): PagerDutyEventAction {
  switch (status) {
    case 'acknowledged':
      return 'acknowledge';
    case 'resolved':
      return 'resolve';
    case 'triggered':
    default:
      return 'trigger';
  }
}

/**
 * Stable dedup key: `crashlab:<run>:<signature-hash>`. Hashing keeps the key
 * inside PagerDuty's 255-character limit even for very long signatures, while
 * the run prefix keeps it debuggable.
 */
export function buildDedupKey(runId: string, signature: string): string {
  const digest = createHash('sha256').update(`${runId}\u0000${signature}`, 'utf8').digest('hex');
  return `crashlab:${runId}:${digest.slice(0, 32)}`;
}

/**
 * Preferred key for an inbound event. PagerDuty echoes our `dedup_key` as
 * `incident_key` for events we triggered; incidents created directly in
 * PagerDuty fall back to the incident id.
 */
export function dedupKeyFromInbound(event: {
  incidentKey?: string;
  incidentId?: string;
}): string | undefined {
  if (event.incidentKey && event.incidentKey.trim() !== '') return event.incidentKey.trim();
  if (event.incidentId && event.incidentId.trim() !== '') return `pagerduty:${event.incidentId.trim()}`;
  return undefined;
}
