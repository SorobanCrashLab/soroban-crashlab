import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AppendOnlyViolationError, AuditLog, createInMemoryAuditGateway, hashEntry, verifyChain, type AuditEntry,
} from './audit-log';
import {
  checkpointIfIntact, CheckpointRegressionError, createCheckpoint, createFileCheckpointStore,
  createInMemoryCheckpointStore, firstBadEntry, verifyAuditIntegrity, type AuditCheckpoint,
} from './audit-checkpoint';
import { getAuditCheckpointStore, resetAuditCheckpointStore } from './audit-access';

const KEY = 'checkpoint-signing-key-for-tests';
const N = 6;

function build(): AuditEntry[] {
  let t = 0;
  const log = new AuditLog({ now: () => new Date(Date.parse('2026-01-01T00:00:00Z') + t++ * 1000) });
  for (let i = 1; i <= N; i++) log.append({ action: 'run.delete', target: `run-${i}`, actor: `u${i}`, metadata: { n: i } });
  return log.list();
}

/** Recomputes hashes and links from `from` onward, as a careful attacker would. */
function rechain(entries: AuditEntry[], from: number): AuditEntry[] {
  const out = entries.map((e) => ({ ...e }));
  for (let i = from; i < out.length; i++) {
    out[i].sequence = i + 1;
    out[i].prevHash = i === 0 ? out[0].prevHash : out[i - 1].hash;
    const { hash: _h, ...rest } = out[i];
    out[i].hash = hashEntry(rest);
  }
  return out;
}

let entries: AuditEntry[];
beforeEach(() => { entries = build(); });

describe('chain tamper detection names the first bad record', () => {
  it('baseline is intact', () => expect(verifyChain(entries).status).toBe('intact'));

  for (const field of ['actor', 'target', 'action', 'timestamp'] as const) {
    it(`edit of ${field} on entry 3`, () => {
      const t = entries.map((e) => ({ ...e }));
      (t[2] as unknown as Record<string, string>)[field] = field === 'action' ? 'dlq.purge' : 'forged';
      expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 3 });
    });
  }

  it('edit of nested metadata on entry 2', () => {
    const t = entries.map((e) => ({ ...e }));
    t[1].metadata = { n: 999 };
    expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 2 });
  });

  it('injecting an orgId into a legacy entry is detected', () => {
    const t = entries.map((e) => ({ ...e }));
    t[3].orgId = 'evil';
    expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 4 });
  });

  it('deletion of a middle entry is reported at the gap', () => {
    const t = entries.filter((_, i) => i !== 2);
    expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 4 });
  });

  it('deletion of the first entry is reported at the new head', () => {
    expect(verifyChain(entries.slice(1))).toMatchObject({ status: 'broken', brokenAt: 2 });
  });

  it('reordering two entries is reported at the first moved one', () => {
    const t = [...entries];
    [t[1], t[2]] = [t[2], t[1]];
    expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 3 });
  });

  it('inserting a forged entry is detected', () => {
    const forged = { ...entries[1], target: 'forged' };
    const { hash: _h, ...rest } = forged;
    forged.hash = hashEntry(rest);
    const t = [...entries.slice(0, 2), forged, ...entries.slice(2)];
    expect(verifyChain(t).status).toBe('broken');
  });

  it('edit + re-hash of one entry still breaks the link to its successor', () => {
    const t = entries.map((e) => ({ ...e }));
    t[2].target = 'forged';
    const { hash: _h, ...rest } = t[2];
    t[2].hash = hashEntry(rest);
    expect(verifyChain(t)).toMatchObject({ status: 'broken', brokenAt: 4 });
  });

  it('a tampered log reports only the first break, not the whole tail', () => {
    const t = entries.map((e) => ({ ...e }));
    t[1].actor = 'x';
    t[4].actor = 'y';
    expect(verifyChain(t)).toMatchObject({ brokenAt: 2 });
  });
});

describe('storage boundary refuses tampering', () => {
  const attempt = (mutate: (e: AuditEntry[]) => AuditEntry[]) => {
    const gateway = createInMemoryAuditGateway(entries);
    const log = new AuditLog({ gateway });
    // Reach through the log's guarded gateway by appending with a poisoned store.
    return () => {
      const guarded = (log as unknown as { gateway: { save(e: AuditEntry[]): void } }).gateway;
      guarded.save(mutate(gateway.load()));
    };
  };
  it('rejects edit', () => expect(attempt((e) => e.map((x, i) => (i === 1 ? { ...x, actor: 'z' } : x)))).toThrow(AppendOnlyViolationError));
  it('rejects delete', () => expect(attempt((e) => e.filter((_, i) => i !== 1))).toThrow(AppendOnlyViolationError));
  it('rejects truncate', () => expect(attempt((e) => e.slice(0, 3))).toThrow(AppendOnlyViolationError));
  it('rejects reorder', () => expect(attempt((e) => [e[1], e[0], ...e.slice(2)])).toThrow(AppendOnlyViolationError));
  it('accepts a pure append', () => {
    const log = new AuditLog({ gateway: createInMemoryAuditGateway(entries) });
    expect(() => log.append({ action: 'dlq.purge', target: 't' })).not.toThrow();
    expect(log.verify().status).toBe('intact');
  });
});

describe('signed checkpoints catch what the chain cannot', () => {
  it('detects tail truncation (chain alone still verifies)', () => {
    const cp = createCheckpoint(entries, KEY)!;
    const truncated = entries.slice(0, 4);
    expect(verifyChain(truncated).status).toBe('intact');
    expect(verifyAuditIntegrity(truncated, cp, KEY)).toMatchObject({ status: 'broken', checkpoint: 'truncated', brokenAt: 5 });
  });

  it('detects a full rewrite with recomputed hashes', () => {
    const cp = createCheckpoint(entries, KEY)!;
    const t = entries.map((e) => ({ ...e }));
    t[1].actor = 'attacker';
    const rewritten = rechain(t, 1);
    expect(verifyChain(rewritten).status).toBe('intact');
    expect(verifyAuditIntegrity(rewritten, cp, KEY)).toMatchObject({ status: 'broken', checkpoint: 'mismatch' });
  });

  it('detects a forged checkpoint signature', () => {
    const cp = createCheckpoint(entries, KEY)!;
    expect(verifyAuditIntegrity(entries, { ...cp, headHash: 'f'.repeat(64) }, KEY).checkpoint).toBe('invalid_signature');
    expect(verifyAuditIntegrity(entries, cp, 'wrong-key').checkpoint).toBe('invalid_signature');
  });

  it('a mid-chain edit is attributed to the first bad record even with a valid checkpoint', () => {
    const cp = createCheckpoint(entries, KEY)!;
    const t = entries.map((e) => ({ ...e }));
    t[2].target = 'forged';
    expect(verifyAuditIntegrity(t, cp, KEY)).toMatchObject({ status: 'broken', brokenAt: 3 });
  });

  it('missing checkpoint or key is reported, not treated as verified', () => {
    expect(verifyAuditIntegrity(entries, null, KEY).checkpoint).toBe('missing');
    expect(verifyAuditIntegrity(entries, createCheckpoint(entries, KEY), undefined).checkpoint).toBe('missing');
  });

  it('anchors survive a restart: persisted JSON entries + checkpoint still verify, and still catch tampering', () => {
    const store = createInMemoryCheckpointStore();
    store.save(createCheckpoint(entries, KEY)!);
    // "Restart": everything goes through JSON, as it would via durable storage.
    const reloadedEntries = JSON.parse(JSON.stringify(entries)) as AuditEntry[];
    const reloadedCp = JSON.parse(JSON.stringify(store.latest())) as AuditCheckpoint;
    expect(verifyAuditIntegrity(reloadedEntries, reloadedCp, KEY)).toMatchObject({ status: 'intact', checkpoint: 'verified', checkpointSequence: N });
    reloadedEntries.pop();
    expect(verifyAuditIntegrity(reloadedEntries, reloadedCp, KEY).checkpoint).toBe('truncated');
  });

  it('a log that grows after the checkpoint still verifies against it', () => {
    const cp = createCheckpoint(entries, KEY)!;
    const log = new AuditLog({ gateway: createInMemoryAuditGateway(entries) });
    log.append({ action: 'dlq.purge', target: 'later' });
    expect(verifyAuditIntegrity(log.list(), cp, KEY)).toMatchObject({ status: 'intact', checkpoint: 'verified' });
  });
});

describe('durable anchors (#2523)', () => {
  let dir: string;
  let file: string;
  const originalPath = process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crashlab-audit-anchors-'));
    file = path.join(dir, 'nested', 'checkpoints.jsonl');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (originalPath === undefined) delete process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH;
    else process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH = originalPath;
    resetAuditCheckpointStore();
  });

  it('an anchor written by one process is read back by a fresh store on the same file', () => {
    createFileCheckpointStore(file).save(createCheckpoint(entries, KEY)!);
    const afterRestart = createFileCheckpointStore(file);
    expect(afterRestart.latest()).toEqual(createFileCheckpointStore(file).latest());
    expect(verifyAuditIntegrity(entries, afterRestart.latest(), KEY)).toMatchObject({
      status: 'intact', checkpoint: 'verified', checkpointSequence: N,
    });
  });

  it('after a restart, edits and truncation are still caught and the first bad entry is named', () => {
    createFileCheckpointStore(file).save(createCheckpoint(entries, KEY)!);
    const anchor = createFileCheckpointStore(file).latest();

    const edited = entries.map((e) => ({ ...e }));
    edited[3].actor = 'attacker';
    const editReport = verifyAuditIntegrity(edited, anchor, KEY);
    expect(editReport).toMatchObject({ status: 'broken', brokenAt: 4 });
    expect(firstBadEntry(edited, editReport)).toMatchObject({ sequence: 4, actor: 'attacker' });

    const rewritten = rechain(edited, 3);
    expect(verifyAuditIntegrity(rewritten, anchor, KEY)).toMatchObject({ status: 'broken', checkpoint: 'mismatch' });

    const truncated = entries.slice(0, 3);
    const truncReport = verifyAuditIntegrity(truncated, anchor, KEY);
    expect(truncReport).toMatchObject({ status: 'broken', checkpoint: 'truncated', brokenAt: 4 });
    expect(firstBadEntry(truncated, truncReport)).toBeNull();
  });

  it('the anchor only moves forward: regressions and same-sequence rewrites are refused', () => {
    for (const store of [createFileCheckpointStore(file), createInMemoryCheckpointStore()]) {
      store.save(createCheckpoint(entries, KEY)!);
      expect(() => store.save(createCheckpoint(entries.slice(0, 3), KEY)!)).toThrow(CheckpointRegressionError);
      const forged = { ...createCheckpoint(entries, KEY)!, headHash: 'f'.repeat(64) };
      expect(() => store.save(forged)).toThrow(CheckpointRegressionError);
      expect(store.latest()?.sequence).toBe(N);
    }
  });

  it('a torn or garbage line is skipped; a forged line is caught by its signature', () => {
    const store = createFileCheckpointStore(file);
    store.save(createCheckpoint(entries.slice(0, 4), KEY)!);
    fs.appendFileSync(file, '{"sequence":6,"headHash"');
    expect(createFileCheckpointStore(file).latest()?.sequence).toBe(4);

    fs.appendFileSync(file, `\n${JSON.stringify({ ...createCheckpoint(entries, KEY)!, signature: '0'.repeat(64) })}\n`);
    expect(verifyAuditIntegrity(entries, createFileCheckpointStore(file).latest(), KEY).checkpoint).toBe('invalid_signature');
  });

  it('refuses to re-anchor a truncated log, so the truncation cannot be laundered', () => {
    const store = createFileCheckpointStore(file);
    expect(checkpointIfIntact(entries, store, KEY)).toMatchObject({ ok: true, checkpoint: { sequence: N } });

    const attempt = checkpointIfIntact(entries.slice(0, 4), createFileCheckpointStore(file), KEY);
    expect(attempt).toMatchObject({ ok: false, integrity: { status: 'broken', checkpoint: 'truncated', brokenAt: 5 } });
    expect(createFileCheckpointStore(file).latest()?.sequence).toBe(N);
  });

  it('refuses to re-anchor an edited log and keeps anchoring a log that only grew', () => {
    const store = createFileCheckpointStore(file);
    checkpointIfIntact(entries, store, KEY);
    const edited = entries.map((e) => ({ ...e }));
    edited[0].target = 'forged';
    expect(checkpointIfIntact(edited, store, KEY)).toMatchObject({ ok: false, integrity: { brokenAt: 1 } });

    const log = new AuditLog({ gateway: createInMemoryAuditGateway(entries) });
    log.append({ action: 'dlq.purge', target: 'later' });
    expect(checkpointIfIntact(log.list(), store, KEY)).toMatchObject({ ok: true, checkpoint: { sequence: N + 1 } });
  });

  it('the process store uses CRASHLAB_AUDIT_CHECKPOINT_PATH and survives a process reset', () => {
    process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH = file;
    resetAuditCheckpointStore();
    getAuditCheckpointStore().save(createCheckpoint(entries, KEY)!);
    resetAuditCheckpointStore(); // "restart"
    expect(getAuditCheckpointStore().latest()).toMatchObject({ sequence: N, headHash: entries[N - 1].hash });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
