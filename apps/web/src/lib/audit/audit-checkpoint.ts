/**
 * Signed checkpoints over the audit chain head (#1895).
 *
 * The hash chain alone proves the log is internally consistent, but someone
 * with write access to the store can rewrite every entry, recompute every
 * hash, or simply drop the tail — and the chain still verifies. A checkpoint
 * is the chain head (sequence + hash) signed with a key that is not in the
 * audit store (`AUDIT_CHECKPOINT_KEY`) and stored separately. Verifying the
 * log against the latest checkpoint catches rewrites and truncation that the
 * chain cannot.
 *
 * Anchors must outlive the process (#2523): `createFileCheckpointStore` keeps
 * them in an append-only JSON-lines file, and a store never accepts a
 * checkpoint that moves the anchor backwards. New checkpoints are only signed
 * over a log that still verifies, so a truncated or rewritten log cannot be
 * re-anchored to hide what was removed.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyChain, type AuditEntry, type ChainVerification } from './audit-log';

export interface AuditCheckpoint {
  sequence: number;
  headHash: string;
  signedAt: string;
  signature: string;
}

export interface CheckpointStore {
  latest(): AuditCheckpoint | null;
  save(checkpoint: AuditCheckpoint): void;
}

export class CheckpointRegressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointRegressionError';
  }
}

/**
 * An anchor only moves forward. Re-anchoring at a lower sequence, or at the
 * same sequence with a different hash, is how a truncation or rewrite would be
 * laundered, so every store refuses it.
 */
function assertAdvances(previous: AuditCheckpoint | null, next: AuditCheckpoint): void {
  if (!previous) return;
  if (next.sequence < previous.sequence) {
    throw new CheckpointRegressionError(
      `checkpoint at entry ${next.sequence} would move the anchor back from entry ${previous.sequence}`,
    );
  }
  if (next.sequence === previous.sequence && next.headHash !== previous.headHash) {
    throw new CheckpointRegressionError(`checkpoint would re-anchor entry ${next.sequence} to a different hash`);
  }
}

export function createInMemoryCheckpointStore(): CheckpointStore {
  const checkpoints: AuditCheckpoint[] = [];
  return {
    latest: () => checkpoints.at(-1) ?? null,
    save: (checkpoint) => {
      assertAdvances(checkpoints.at(-1) ?? null, checkpoint);
      checkpoints.push(checkpoint);
    },
  };
}

function parseCheckpoint(line: string): AuditCheckpoint | null {
  try {
    const value = JSON.parse(line) as Partial<AuditCheckpoint> | null;
    if (
      !value ||
      !Number.isInteger(value.sequence) ||
      (value.sequence as number) < 1 ||
      typeof value.headHash !== 'string' ||
      typeof value.signedAt !== 'string' ||
      typeof value.signature !== 'string'
    ) {
      return null;
    }
    return {
      sequence: value.sequence as number,
      headHash: value.headHash,
      signedAt: value.signedAt,
      signature: value.signature,
    };
  } catch {
    return null;
  }
}

/**
 * Durable anchors: one checkpoint per line, appended, never rewritten. The
 * newest well-formed line is the anchor; a torn or garbage line (a crash
 * mid-append) is skipped rather than trusted, and every anchor read is still
 * signature-checked by `verifyAuditIntegrity`.
 */
export function createFileCheckpointStore(filePath: string): CheckpointStore {
  const read = (): AuditCheckpoint | null => {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const lines = raw.split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const checkpoint = lines[index].trim() ? parseCheckpoint(lines[index]) : null;
      if (checkpoint) return checkpoint;
    }
    return null;
  };

  return {
    latest: read,
    save: (checkpoint) => {
      assertAdvances(read(), checkpoint);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(checkpoint)}\n`, { encoding: 'utf8', mode: 0o600 });
    },
  };
}

function sign(key: string, sequence: number, headHash: string, signedAt: string): string {
  return createHmac('sha256', key).update(`crashlab-audit-checkpoint:v1:${sequence}:${headHash}:${signedAt}`).digest('hex');
}

export function createCheckpoint(entries: readonly AuditEntry[], key: string, now: Date = new Date()): AuditCheckpoint | null {
  const head = entries.at(-1);
  if (!head) return null;
  const signedAt = now.toISOString();
  return { sequence: head.sequence, headHash: head.hash, signedAt, signature: sign(key, head.sequence, head.hash, signedAt) };
}

export interface IntegrityReport extends ChainVerification {
  checkpoint: 'verified' | 'missing' | 'invalid_signature' | 'mismatch' | 'truncated';
  checkpointSequence?: number;
}

/** True when the log or its anchor shows tampering; a missing anchor alone does not. */
export function isIntegrityBroken(report: IntegrityReport): boolean {
  return report.status === 'broken' || report.checkpoint === 'invalid_signature';
}

/**
 * The stored entry the report blames, for operators: verification names the
 * first bad record, not just its number. Null when nothing is broken or the
 * blamed entry is missing (truncation).
 */
export function firstBadEntry(entries: readonly AuditEntry[], report: ChainVerification): AuditEntry | null {
  if (report.status !== 'broken' || report.brokenAt === undefined) return null;
  return entries.find((entry) => entry.sequence === report.brokenAt) ?? entries[report.brokenAt - 1] ?? null;
}

/**
 * Chain verification plus the checkpoint: the signature must hold, the log
 * must still reach the checkpointed sequence, and the entry there must carry
 * the checkpointed hash.
 */
export function verifyAuditIntegrity(
  entries: readonly AuditEntry[],
  checkpoint: AuditCheckpoint | null,
  key: string | undefined,
): IntegrityReport {
  const chain = verifyChain(entries);
  if (!checkpoint || !key) return { ...chain, checkpoint: 'missing' };

  const expected = Buffer.from(sign(key, checkpoint.sequence, checkpoint.headHash, checkpoint.signedAt));
  const actual = Buffer.from(checkpoint.signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ...chain, checkpoint: 'invalid_signature', checkpointSequence: checkpoint.sequence };
  }

  if (entries.length < checkpoint.sequence) {
    return {
      status: 'broken',
      brokenAt: entries.length + 1,
      reason: `Log ends at entry ${entries.length} but entry ${checkpoint.sequence} was checkpointed — entries were removed.`,
      checkpoint: 'truncated',
      checkpointSequence: checkpoint.sequence,
    };
  }

  if (entries[checkpoint.sequence - 1]?.hash !== checkpoint.headHash) {
    return {
      status: 'broken',
      brokenAt: chain.status === 'broken' ? chain.brokenAt : checkpoint.sequence,
      reason: chain.reason ?? `Entry ${checkpoint.sequence} differs from the signed checkpoint — the log was rewritten.`,
      checkpoint: 'mismatch',
      checkpointSequence: checkpoint.sequence,
    };
  }

  return { ...chain, checkpoint: 'verified', checkpointSequence: checkpoint.sequence };
}

export type CheckpointAttempt =
  | { ok: true; checkpoint: AuditCheckpoint | null }
  | { ok: false; integrity: IntegrityReport };

/**
 * Signs and stores a new anchor only over a log that still verifies against
 * the current one. Signing a truncated or rewritten log would launder the
 * tampering into a fresh, valid anchor.
 */
export function checkpointIfIntact(
  entries: readonly AuditEntry[],
  store: CheckpointStore,
  key: string,
  now: Date = new Date(),
): CheckpointAttempt {
  const integrity = verifyAuditIntegrity(entries, store.latest(), key);
  if (isIntegrityBroken(integrity)) return { ok: false, integrity };
  const checkpoint = createCheckpoint(entries, key, now);
  if (checkpoint) store.save(checkpoint);
  return { ok: true, checkpoint };
}
