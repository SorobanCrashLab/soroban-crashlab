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
import { getArtifactHash, getBaselineKey } from './diffConfig';
import {
  createGovernanceState,
  getApprovalHistory,
  proposeBaselineUpdate,
  recordBaselineApproval,
  resolveApprovalForArtifact,
} from './governance';
import { indexSnapshotArtifact } from './ingest';

describe('visual review governance artifact-bound approvals', () => {
  it('requires a fresh approval when the artifact hash changes for the same baseline', () => {
    const first = indexSnapshotArtifact({
      id: 'run-1',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-1',
          suite: 'storybook',
          component: 'Button',
          route: '/button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0,
          status: 'changed',
          afterArtifact: 'artifact-v1',
        },
      ],
    }).changes[0];

    const second = indexSnapshotArtifact({
      id: 'run-2',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-2',
          suite: 'storybook',
          component: 'Button',
          route: '/button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0,
          status: 'changed',
          afterArtifact: 'artifact-v2',
        },
      ],
    }).changes[0];

    const state = createGovernanceState();
    const proposalV1 = proposeBaselineUpdate(state, {
      id: 'proposal-1',
      changeId: first.id,
      baselineKey: first.baselineKey,
      artifactHash: first.artifactHash,
      rationale: 'Intentional spacing update',
      proposedBy: 'alice',
      createdAt: '2026-12-17T00:00:00Z',
    });
    recordBaselineApproval(state, {
      id: 'approval-1',
      proposalId: proposalV1.id,
      decision: 'approve',
      rationale: 'Looks right',
      reviewer: 'bob',
      createdAt: '2026-12-17T00:01:00Z',
    });

    expect(resolveApprovalForArtifact(state, first)).toMatchObject({
      status: 'approved',
      artifactHash: first.artifactHash,
      approval: { id: 'approval-1', artifactHash: first.artifactHash },
    });

    // A new artifact for the same baseline must not inherit the old approval.
    const pending = resolveApprovalForArtifact(state, second);
    expect(pending.status).toBe('unapproved');
    expect(pending).toMatchObject({
      reason: 'artifact-replaced',
      artifactHash: second.artifactHash,
    });
    expect(pending.supersededApprovals).toHaveLength(1);
    expect(pending.supersededApprovals[0].artifactHash).toBe(first.artifactHash);

    const proposalV2 = proposeBaselineUpdate(state, {
      id: 'proposal-2',
      changeId: second.id,
      baselineKey: second.baselineKey,
      artifactHash: second.artifactHash,
      rationale: 'Follow-up visual update',
      proposedBy: 'alice',
      createdAt: '2026-12-17T00:02:00Z',
    });

    expect(proposalV2.version).toBe(2);
    expect(resolveApprovalForArtifact(state, second).status).toBe('unapproved');

    recordBaselineApproval(state, {
      id: 'approval-2',
      proposalId: proposalV2.id,
      decision: 'approve',
      rationale: 'Second version approved',
      reviewer: 'carol',
      createdAt: '2026-12-17T00:03:00Z',
    });

    expect(resolveApprovalForArtifact(state, second)).toMatchObject({
      status: 'approved',
      artifactHash: second.artifactHash,
      approval: { id: 'approval-2', version: 2 },
    });
  });

  it('preserves approval history and keeps old approvals from applying to replaced artifacts', () => {
    const baselineKey = getBaselineKey({
      suite: 'storybook',
      component: 'Card',
      viewport: 'mobile',
      theme: 'dark',
      browser: 'webkit',
    });
    const v1Hash = getArtifactHash({ baselineKey, afterArtifact: 'card-v1' });
    const v2Hash = getArtifactHash({ baselineKey, afterArtifact: 'card-v2' });
    const state = createGovernanceState();

    const p1 = proposeBaselineUpdate(state, {
      id: 'p1',
      changeId: 'c1',
      baselineKey,
      artifactHash: v1Hash,
      rationale: 'v1',
      proposedBy: 'alice',
      createdAt: '2026-12-17T01:00:00Z',
    });
    recordBaselineApproval(state, {
      id: 'a1',
      proposalId: p1.id,
      decision: 'approve',
      rationale: 'ok',
      reviewer: 'bob',
      createdAt: '2026-12-17T01:01:00Z',
    });

    proposeBaselineUpdate(state, {
      id: 'p2',
      changeId: 'c2',
      baselineKey,
      artifactHash: v2Hash,
      rationale: 'v2',
      proposedBy: 'alice',
      createdAt: '2026-12-17T01:02:00Z',
    });

    const history = getApprovalHistory(state, baselineKey);
    expect(history.proposals.map((p) => [p.id, p.status, p.artifactHash])).toEqual([
      ['p1', 'approved', v1Hash],
      ['p2', 'pending', v2Hash],
    ]);
    expect(history.approvals.map((a) => [a.id, a.artifactHash, a.version])).toEqual([
      ['a1', v1Hash, 1],
    ]);

    // Old approval is still in history...
    expect(history.approvals.find((a) => a.id === 'a1')?.artifactHash).toBe(v1Hash);
    // ...but it must not apply to the new artifact.
    expect(resolveApprovalForArtifact(state, { baselineKey, artifactHash: v2Hash })).toMatchObject({
      status: 'unapproved',
      reason: 'artifact-replaced',
    });
    // And the old artifact remains historically approved.
    expect(resolveApprovalForArtifact(state, { baselineKey, artifactHash: v1Hash })).toMatchObject({
      status: 'approved',
      approval: { id: 'a1' },
    });
  });

  it('refuses to approve a superseded proposal after artifact replacement', () => {
    const baselineKey = 'storybook|Dialog||desktop|light|chromium';
    const state = createGovernanceState();
    proposeBaselineUpdate(state, {
      id: 'p-old',
      changeId: 'c-old',
      baselineKey,
      artifactHash: 'fnv1a-old',
      rationale: 'old',
      proposedBy: 'alice',
      createdAt: '2026-12-17T02:00:00Z',
    });
    proposeBaselineUpdate(state, {
      id: 'p-new',
      changeId: 'c-new',
      baselineKey,
      artifactHash: 'fnv1a-new',
      rationale: 'new',
      proposedBy: 'alice',
      createdAt: '2026-12-17T02:01:00Z',
    });

    expect(() =>
      recordBaselineApproval(state, {
        id: 'a-old',
        proposalId: 'p-old',
        decision: 'approve',
        rationale: 'stale',
        reviewer: 'bob',
        createdAt: '2026-12-17T02:02:00Z',
      }),
    ).toThrow(/superseded/);
  });
});
