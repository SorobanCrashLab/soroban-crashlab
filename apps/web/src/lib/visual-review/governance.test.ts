import { describe, expect, it } from 'vitest';

import {
  invalidateBaselineApprovals,
  isBaselineApprovalValid,
  replaceArtifactHash,
  type BaselineApproval,
} from './governance';
import { indexSnapshotArtifact } from './ingest';

describe('visual review approval versioning', () => {
  const approval: BaselineApproval = {
    id: 'approval-1',
    proposalId: 'proposal-1',
    decision: 'approve',
    rationale: 'Matches the intended visual baseline',
    reviewer: 'qa@example.com',
    createdAt: '2026-12-19T10:00:00Z',
    artifactHash: 'sha256:artifact-v1',
  };

  it('invalidates an approval when the artifact hash is replaced', () => {
    const result = invalidateBaselineApprovals([approval], {
      previousHash: 'sha256:artifact-v1',
      newHash: 'sha256:artifact-v2',
      now: '2026-12-19T11:00:00Z',
    });

    expect(result.invalidatedCount).toBe(1);
    expect(result.approvals).toHaveLength(1);
    expect(result.approvals[0].status).toBe('invalidated');
    expect(result.approvals[0].invalidatedForArtifactHash).toBe('sha256:artifact-v2');
    expect(isBaselineApprovalValid(result.approvals[0], 'sha256:artifact-v1')).toBe(false);
    expect(isBaselineApprovalValid(result.approvals[0], 'sha256:artifact-v2')).toBe(false);
  });

  it('preserves the original approval and invalidation event in history', () => {
    const result = replaceArtifactHash([approval], {
      previousHash: 'sha256:artifact-v1',
      newHash: 'sha256:artifact-v2',
      now: '2026-12-19T11:00:00Z',
    });

    expect(result.history.map((entry) => entry.event)).toEqual([
      'approved',
      'invalidated',
    ]);
    expect(result.history[0].approval).toEqual(approval);
    expect(result.history[0].artifactHash).toBe('sha256:artifact-v1');
    expect(result.history[1].artifactHash).toBe('sha256:artifact-v2');
  });

  it('does nothing when the artifact hash is unchanged', () => {
    const result = invalidateBaselineApprovals([approval], {
      previousHash: 'sha256:artifact-v1',
      newHash: 'sha256:artifact-v1',
    });

    expect(result.invalidatedCount).toBe(0);
    expect(result.history).toEqual([]);
    expect(isBaselineApprovalValid(result.approvals[0], 'sha256:artifact-v1')).toBe(true);
  });

  it('indexes an artifact hash from an ingested snapshot run', () => {
    const run = indexSnapshotArtifact({
      id: 'run-1',
      suites: ['checkout'],
      changes: [],
      artifact_hash: 'sha256:artifact-v2',
    });

    expect(run.artifactHash).toBe('sha256:artifact-v2');
  });
});
