/**
 * Audit log verification CLI (#1895, #2523).
 *
 *   CRASHLAB_AUDIT_CHECKPOINT_KEY=... pnpm --dir apps/web exec jiti scripts/audit-verify.ts \
 *     --input audit.json [--checkpoint checkpoint.json | --checkpoint-store checkpoints.jsonl]
 *
 * `--input` is a JSON export (`{ entries: [...] }` from /api/audit/export or a
 * bare array). Entries are re-sorted by sequence before verification. The
 * anchor is either a single checkpoint JSON (`--checkpoint`) or the durable
 * anchor file the server appends to (`--checkpoint-store`, the file named by
 * CRASHLAB_AUDIT_CHECKPOINT_PATH); without either the chain alone is checked.
 * Exits 1 and prints the first tampered entry when the chain or anchor fails.
 */

import fs from 'node:fs';
import {
  createFileCheckpointStore,
  firstBadEntry,
  isIntegrityBroken,
  verifyAuditIntegrity,
  type AuditCheckpoint,
} from '../src/lib/audit/audit-checkpoint';
import type { AuditEntry } from '../src/lib/audit/audit-log';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const input = arg('input');
if (!input) {
  console.error('usage: audit-verify.ts --input audit.json [--checkpoint checkpoint.json | --checkpoint-store checkpoints.jsonl]');
  process.exit(2);
}

const parsed = JSON.parse(fs.readFileSync(input, 'utf8')) as AuditEntry[] | { entries: AuditEntry[] };
const entries = (Array.isArray(parsed) ? parsed : parsed.entries).slice().sort((a, b) => a.sequence - b.sequence);
const checkpointPath = arg('checkpoint');
const checkpointStorePath = arg('checkpoint-store');
const checkpoint = checkpointPath
  ? (JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as AuditCheckpoint)
  : checkpointStorePath
    ? createFileCheckpointStore(checkpointStorePath).latest()
    : null;

const report = verifyAuditIntegrity(entries, checkpoint, process.env.CRASHLAB_AUDIT_CHECKPOINT_KEY);
console.log(JSON.stringify({ entries: entries.length, ...report, firstBadEntry: firstBadEntry(entries, report) }, null, 2));
process.exit(isIntegrityBroken(report) ? 1 : 0);
