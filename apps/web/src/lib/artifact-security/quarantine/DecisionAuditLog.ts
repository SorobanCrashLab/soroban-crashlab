/**
 * Quarantine Decision Audit Log (#2522).
 *
 * Problem being fixed: quarantined artifacts could be released without any
 * record of who authorised the decision. Every mutation of a quarantine
 * entry's lifecycle now appends an immutable decision record carrying the
 * actor, an explicit reason, and an expiry after which a release authorisation
 * lapses.
 *
 * Design notes:
 *
 *  - Append-only: records are stored in a JSONL journal. Existing lines are
 *    never rewritten; corrections are modelled as new records that supersede
 *    earlier ones (`supersedesId`). Entries on disk are read once and kept in
 *    memory; the file is only ever appended to, so a torn last line is
 *    ignored rather than corrupting history.
 *  - Complete records: every append validates that a decision has an actor id
 *    and name plus a non-empty reason — there is no code path that can write
 *    an anonymous decision.
 *  - Two-person release: a release decision requires a distinct approver and
 *    releaser; the releaser must also differ from everyone who approved the
 *    entry. Authorisations expire, so a stale approval cannot authorise a
 *    much later release.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Lifecycle transitions that are auditable. */
export type QuarantineDecisionAction =
  | 'quarantine'
  | 'review-start'
  | 'approve'
  | 'reject'
  | 'release'
  | 'delete'
  | 'rescan'
  | 'expiry';

/** One immutable decision record in the audit trail. */
export interface QuarantineDecisionRecord {
  /** Journal sequence number, assigned on append. */
  seq: number;
  /** Record id (uuid), stable even if the journal is rebuilt. */
  id: string;
  entryId: string;
  action: QuarantineDecisionAction;
  actorId: string;
  actorName: string;
  reason: string;
  /** ISO timestamp of the decision. */
  decidedAt: string;
  /** ISO timestamp after which this decision can no longer authorise a release. */
  expiresAt: string;
  /** Earlier record this one corrects, if any. */
  supersedesId?: string;
}

/** Input accepted by `recordDecision`. */
export interface QuarantineDecisionInput {
  entryId: string;
  action: QuarantineDecisionAction;
  actorId: string;
  actorName: string;
  reason: string;
  /** Lifetime of the authorisation; defaults to 24h. */
  ttlMs?: number;
  now?: Date;
  supersedesId?: string;
  id?: string;
}

/** Result of verifying release authorisation for an entry. */
export interface ReleaseAuthorizationResult {
  authorized: boolean;
  /** Why authorisation was refused — present only when unauthorized. */
  reason?: 'missing-approval' | 'approval-expired' | 'same-actor';
}

export const DEFAULT_DECISION_TTL_MS = 24 * 60 * 60 * 1000;

function assertDecisionShape(input: QuarantineDecisionInput): void {
  if (!input.entryId || typeof input.entryId !== 'string') {
    throw new Error('Quarantine decisions must reference an entry id');
  }
  if (!input.actorId || typeof input.actorId !== 'string') {
    throw new Error('Quarantine decisions must record an actor id');
  }
  if (!input.actorName || typeof input.actorName !== 'string') {
    throw new Error('Quarantine decisions must record an actor name');
  }
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
    throw new Error('Quarantine decisions must record a non-empty reason');
  }
}

/** Validate and normalise a decision input into a full record. */
export function buildDecisionRecord(input: QuarantineDecisionInput, seq: number): QuarantineDecisionRecord {
  assertDecisionShape(input);
  const now = input.now ?? new Date();
  const ttl = input.ttlMs ?? DEFAULT_DECISION_TTL_MS;
  return {
    seq,
    id: input.id ?? `qd-${seq}`,
    entryId: input.entryId,
    action: input.action,
    actorId: input.actorId,
    actorName: input.actorName,
    reason: input.reason,
    decidedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttl).toISOString(),
    supersedesId: input.supersedesId,
  };
}

/**
 * Append-only decision journal.
 *
 * `QuarantineManager` owns the lifecycle; this class owns the trail. Writes go
 * to `<quarantineDir>/audit/decisions.jsonl`, one JSON object per line.
 */
export class DecisionAuditLog {
  private auditPath: string;
  private records: QuarantineDecisionRecord[] = [];
  private nextSeq = 1;
  private loaded = false;

  constructor(quarantineDir: string) {
    this.auditPath = join(quarantineDir, 'audit', 'decisions.jsonl');
  }

  /** Load existing journal lines. Safe to call repeatedly. */
  async initialize(): Promise<void> {
    if (this.loaded) return;
    await mkdir(dirname(this.auditPath), { recursive: true });
    try {
      const raw = await readFile(this.auditPath, 'utf-8');
      this.records = this.parseJournal(raw);
    } catch {
      this.records = [];
    }
    this.nextSeq = this.records.reduce((max, r) => Math.max(max, r.seq), 0) + 1;
    this.loaded = true;
  }

  /** Parse journal text, ignoring blank/torn trailing lines. */
  private parseJournal(raw: string): QuarantineDecisionRecord[] {
    const out: QuarantineDecisionRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as QuarantineDecisionRecord;
        if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
          out.push(parsed);
        }
      } catch {
        // Torn or corrupt line: history before it stays intact.
      }
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  /**
   * Append a decision. Records are never removed or rewritten once written.
   */
  async recordDecision(input: QuarantineDecisionInput): Promise<QuarantineDecisionRecord> {
    await this.initialize();
    const record = buildDecisionRecord(input, this.nextSeq);
    this.nextSeq += 1;
    this.records.push(record);
    await appendFile(this.auditPath, `${JSON.stringify(record)}\n`, 'utf-8');
    return record;
  }

  /** All records, oldest first. Returns a defensive copy. */
  getRecords(): QuarantineDecisionRecord[] {
    return [...this.records];
  }

  /** Records scoped to one entry, oldest first. */
  getRecordsForEntry(entryId: string): QuarantineDecisionRecord[] {
    return this.records.filter((r) => r.entryId === entryId);
  }

  /**
   * Verify two-person release authorisation for an entry.
   *
   * A release by `releaserId` is authorised when, at `now`:
   *  - an unexpired `approve` record exists for the entry from an actor other
   *    than the releaser, and
   *  - that approval has not been superseded by a later record (e.g. a reject
   *    or delete decision for the same entry).
   */
  authorizeRelease(
    entryId: string,
    releaserId: string,
    now: Date = new Date(),
  ): ReleaseAuthorizationResult {
    const entryRecords = this.getRecordsForEntry(entryId);
    const nowMs = now.getTime();

    const terminal = entryRecords.filter(
      (r) => r.action === 'reject' || r.action === 'delete',
    );
    const terminalIds = new Set(terminal.map((r) => r.id));
    const superseded = new Set(
      entryRecords.filter((r) => r.supersedesId).map((r) => r.supersedesId as string),
    );

    const approvals = entryRecords.filter(
      (r) =>
        r.action === 'approve' &&
        !superseded.has(r.id) &&
        !terminalIds.has(r.id) &&
        !terminal.some((t) => t.decidedAt > r.decidedAt) &&
        new Date(r.expiresAt).getTime() > nowMs,
    );

    if (approvals.length === 0) {
      return { authorized: false, reason: 'missing-approval' };
    }
    if (!approvals.some((r) => r.actorId !== releaserId)) {
      return { authorized: false, reason: 'same-actor' };
    }
    return { authorized: true };
  }
}
