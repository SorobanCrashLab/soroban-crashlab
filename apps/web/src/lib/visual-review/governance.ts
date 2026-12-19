/*
 * governance.ts — #2298
 * Snapshot review records and baseline governance: proposed updates,
 * approvals, history and rollback references (#063/#070).
 */

export type BaselineDecision = 'approve' | 'reject' | 'request-changes';

export interface SnapshotReview {
  id: string;
  changeId: string;
  classification: 'bug' | 'intended' | 'flaky';
  reviewer: string;
  createdAt: string;
}

export interface BaselineProposal {
  id: string;
  baselineId: string;
  rationale: string;
  artifactHash?: string;
  createdAt?: string;
}

export interface BaselineApproval {
  id: string;
  proposalId: string;
  decision: BaselineDecision;
  rationale: string;
  reviewer: string;
  createdAt: string;
  artifactHash?: string;
  status?: 'active' | 'invalidated';
  invalidatedAt?: string;
  invalidatedForArtifactHash?: string;
}

export interface BaselineApprovalHistory {
  approval: BaselineApproval;
  event: 'approved' | 'invalidated';
  createdAt: string;
  artifactHash?: string;
}

export interface ArtifactChangeInput {
  previousHash: string;
  newHash: string;
  now?: string;
}

export interface ArtifactInvalidationResult {
  approvals: BaselineApproval[];
  history: BaselineApprovalHistory[];
  invalidatedCount: number;
}

/** An approval is valid only for the exact artifact version that it reviewed. */
export function isBaselineApprovalValid(
  approval: BaselineApproval,
  artifactHash: string,
): boolean {
  return (
    approval.status !== 'invalidated'
    && approval.artifactHash === artifactHash
  );
}

/**
 * Invalidates approvals when an artifact version changes without deleting the
 * original records.  The returned history is append-only for audit purposes.
 */
export function invalidateBaselineApprovals(
  approvals: readonly BaselineApproval[],
  change: ArtifactChangeInput,
): ArtifactInvalidationResult {
  if (change.previousHash === change.newHash) {
    return { approvals: [...approvals], history: [], invalidatedCount: 0 };
  }

  const invalidatedAt = change.now ?? new Date().toISOString();
  const history: BaselineApprovalHistory[] = [];
  let invalidatedCount = 0;

  const nextApprovals = approvals.map((approval) => {
    if (!isBaselineApprovalValid(approval, change.previousHash)) {
      return { ...approval };
    }

    invalidatedCount += 1;
    const invalidated: BaselineApproval = {
      ...approval,
      status: 'invalidated',
      invalidatedAt,
      invalidatedForArtifactHash: change.newHash,
    };
    history.push({
      approval: { ...approval },
      event: 'approved',
      createdAt: approval.createdAt,
      artifactHash: approval.artifactHash,
    });
    history.push({
      approval: { ...invalidated },
      event: 'invalidated',
      createdAt: invalidatedAt,
      artifactHash: change.newHash,
    });
    return invalidated;
  });

  return { approvals: nextApprovals, history, invalidatedCount };
}

export const replaceArtifactHash = invalidateBaselineApprovals;

export function approvalMatchesArtifact(
  approval: BaselineApproval,
  artifactHash: string,
): boolean {
  return isBaselineApprovalValid(approval, artifactHash);
}
