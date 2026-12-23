import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/audit/audit-access', async (original) => ({
  ...(await original<typeof import('@/lib/audit/audit-access')>()),
  resolveAuditViewer: async () => ({ ok: true, orgId: 'org-1', subject: 'github:maintainer' }),
}));

import { POST } from './route';
import { GET } from '../route';
import { getAuditLog, recordAuditEvent, resetAuditLog } from '@/lib/audit';
import { resetAuditCheckpointStore } from '@/lib/audit/audit-access';

const post = () => POST(new NextRequest('http://localhost/api/audit/checkpoint', { method: 'POST' }));
const read = () => GET(new NextRequest('http://localhost/api/audit'));
const record = (n: number) => {
  for (let i = 1; i <= n; i += 1) recordAuditEvent({ action: 'run.delete', target: `run-${i}`, actor: 'alice', orgId: 'org-1' });
};

describe('POST /api/audit/checkpoint with durable anchors (#2523)', () => {
  const env = { ...process.env };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crashlab-audit-route-'));
    process.env.CRASHLAB_AUDIT_CHECKPOINT_KEY = 'route-test-checkpoint-key';
    process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH = path.join(dir, 'checkpoints.jsonl');
    resetAuditLog();
    resetAuditCheckpointStore();
  });
  afterEach(() => {
    process.env = { ...env };
    resetAuditLog();
    resetAuditCheckpointStore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('anchors the head, and the anchor still verifies the log after a restart', async () => {
    record(4);
    const response = await post();
    expect(response.status).toBe(200);
    expect((await response.json()).data.checkpoint).toMatchObject({ sequence: 4, headHash: getAuditLog().list()[3].hash });

    resetAuditCheckpointStore(); // process restart; the audit log itself is unchanged
    const body = await (await read()).json();
    expect(body.data.integrity).toMatchObject({ status: 'intact', checkpoint: 'verified', checkpointSequence: 4 });
  });

  it('refuses with 409 to re-anchor a log that lost entries, and reports where on read', async () => {
    record(5);
    await post();

    // Restart with a log missing its tail: the durable anchor still remembers entry 5.
    resetAuditCheckpointStore();
    resetAuditLog();
    record(3);

    const refused = await post();
    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body).toMatchObject({
      code: 'AUDIT_INTEGRITY_CONFLICT',
      integrity: { status: 'broken', checkpoint: 'truncated', brokenAt: 4, checkpointSequence: 5 },
    });
    const anchors = fs.readFileSync(process.env.CRASHLAB_AUDIT_CHECKPOINT_PATH!, 'utf8').trim().split('\n');
    expect(anchors).toHaveLength(1);

    const onRead = await (await read()).json();
    expect(onRead.data.integrity).toMatchObject({ status: 'broken', checkpoint: 'truncated' });
  });
});
