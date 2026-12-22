/*
 * governance.ts - #2298 / #2568
 * Snapshot review records and baseline governance: proposed updates,
 * approvals, history and rollback references (#063/#070).
 *
 * Approvals are versioned and bound to an artifact hash. A new artifact for
 * the same baseline key requires a fresh approval; previous approvals remain in
 * history but do not apply to the new hash.
 */

export type BaselineDecision = 'approve' | 'reject' | 'request-changes';

export interface SnapshotReview {
  id: string;
  changeId: string;
  classification: 'bug' | 'intended' | 'flaky';
  reviewer: string;
  createdAt: string;
}

export type BaselineProposalStatus = 'pending' | 'approved' | 'rejected' | 'superseded';

export interface BaselineProposal {
  id: string;
  changeId: string;
  baselineKey: string;
  artifactHash: string;
  version: number;
  rationale: string;
  artifactHash?: string;
  createdAt?: string;
  proposedBy: string;
  createdAt: string;
  status: BaselineProposalStatus;
  supersededByProposalId?: string;
  supersededAt?: string;
  invalidatedReason?: string;
}

export interface BaselineApproval {
  id: string;
  proposalId: string;
  changeId: string;
  baselineKey: string;
  artifactHash: string;
  version: number;
  decision: BaselineDecision;
  rationale: string;
  reviewer: string;
  createdAt: string;
}

export interface BaselineGovernanceState {
  proposals: BaselineProposal[];
  approvals: BaselineApproval[];
  reviews: SnapshotReview[];
}

export interface ProposalInput {
  id: string;
  changeId: string;
  baselineKey: string;
  artifactHash: string;
  rationale: string;
  proposedBy: string;
  createdAt: string;
}

export interface ApprovalInput {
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

export type CurrentApprovalState =
  | {
      status: 'unapproved';
      baselineKey: string;
      artifactHash: string;
      reason: 'no-approval' | 'artifact-replaced' | 'rejected' | 'changes-requested';
      currentProposal?: BaselineProposal;
      latestApprovalForArtifact?: BaselineApproval;
      supersededApprovals: BaselineApproval[];
    }
  | {
      status: 'approved';
      baselineKey: string;
      artifactHash: string;
      proposal: BaselineProposal;
      approval: BaselineApproval;
      supersededApprovals: BaselineApproval[];
    };

export function createGovernanceState(): BaselineGovernanceState {
  return { proposals: [], approvals: [], reviews: [] };
}

function assertNonEmpty(value: string, name: string): void {
  if (!value.trim()) {
    throw new Error(`${name} is required`);
  }
}

function nextVersion(state: BaselineGovernanceState, baselineKey: string): number {
  const versions = state.proposals
    .filter((proposal) => proposal.baselineKey === baselineKey)
    .map((proposal) => proposal.version);
  return (versions.length > 0 ? Math.max(...versions) : 0) + 1;
}

export function proposeBaselineUpdate(
  state: BaselineGovernanceState,
  input: ProposalInput,
): BaselineProposal {
  assertNonEmpty(input.id, 'proposal id');
  assertNonEmpty(input.changeId, 'changeId');
  assertNonEmpty(input.baselineKey, 'baselineKey');
  assertNonEmpty(input.artifactHash, 'artifactHash');
  assertNonEmpty(input.proposedBy, 'proposedBy');
  assertNonEmpty(input.rationale, 'rationale');

  if (state.proposals.some((proposal) => proposal.id === input.id)) {
    throw new Error(`proposal already exists: ${input.id}`);
  }

  for (const proposal of state.proposals) {
    if (proposal.baselineKey !== input.baselineKey || proposal.status !== 'pending') {
      continue;
    }
    if (proposal.artifactHash === input.artifactHash) {
      return proposal;
    }
    proposal.status = 'superseded';
    proposal.supersededByProposalId = input.id;
    proposal.supersededAt = input.createdAt;
    proposal.invalidatedReason = 'artifact-replaced';
  }

  const proposal: BaselineProposal = {
    id: input.id,
    changeId: input.changeId,
    baselineKey: input.baselineKey,
    artifactHash: input.artifactHash,
    version: nextVersion(state, input.baselineKey),
    rationale: input.rationale,
    proposedBy: input.proposedBy,
    createdAt: input.createdAt,
    status: 'pending',
  };
  state.proposals.push(proposal);
  return proposal;
}

function findProposal(state: BaselineGovernanceState, proposalId: string): BaselineProposal {
  const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
  if (!proposal) {
    throw new Error(`unknown proposal: ${proposalId}`);
  }
  return proposal;
}

export function recordBaselineApproval(
  state: BaselineGovernanceState,
  input: ApprovalInput,
): BaselineApproval {
  assertNonEmpty(input.id, 'approval id');
  assertNonEmpty(input.proposalId, 'proposalId');
  assertNonEmpty(input.reviewer, 'reviewer');
  assertNonEmpty(input.rationale, 'rationale');

  if (state.approvals.some((approval) => approval.id === input.id)) {
    throw new Error(`approval already exists: ${input.id}`);
  }

  const proposal = findProposal(state, input.proposalId);
  if (proposal.status === 'superseded') {
    throw new Error(
      `proposal ${proposal.id} is superseded by artifact ${proposal.supersededByProposalId ?? 'replacement'}; a new artifact requires approval`,
    );
  }
  if (proposal.status !== 'pending') {
    throw new Error(`proposal ${proposal.id} is not pending`);
  }

  const approval: BaselineApproval = {
    id: input.id,
    proposalId: proposal.id,
    changeId: proposal.changeId,
    baselineKey: proposal.baselineKey,
    artifactHash: proposal.artifactHash,
    version: proposal.version,
    decision: input.decision,
    rationale: input.rationale,
    reviewer: input.reviewer,
    createdAt: input.createdAt,
  };
  state.approvals.push(approval);

  proposal.status = input.decision === 'approve' ? 'approved' : 'rejected';
  return approval;
}

export function listApprovalsForBaseline(
  state: BaselineGovernanceState,
  baselineKey: string,
): BaselineApproval[] {
  return state.approvals.filter((approval) => approval.baselineKey === baselineKey);
}

export function getApprovalHistory(
  state: BaselineGovernanceState,
  baselineKey: string,
): { proposals: BaselineProposal[]; approvals: BaselineApproval[] } {
  return {
    proposals: state.proposals.filter((proposal) => proposal.baselineKey === baselineKey),
    approvals: listApprovalsForBaseline(state, baselineKey),
  };
}

export function resolveApprovalForArtifact(
  state: BaselineGovernanceState,
  change: { changeId?: string; baselineKey: string; artifactHash: string },
): CurrentApprovalState {
  assertNonEmpty(change.baselineKey, 'baselineKey');
  assertNonEmpty(change.artifactHash, 'artifactHash');

  const approvalsForBaseline = listApprovalsForBaseline(state, change.baselineKey);
  const approvalsForArtifact = approvalsForBaseline.filter(
    (approval) => approval.artifactHash === change.artifactHash,
  );
  const supersededApprovals = approvalsForBaseline.filter(
    (approval) => approval.artifactHash !== change.artifactHash,
  );
  const latestApprovalForArtifact = approvalsForArtifact[approvalsForArtifact.length - 1];
  const currentProposal = [...state.proposals]
    .reverse()
    .find(
      (proposal) =>
        proposal.baselineKey === change.baselineKey && proposal.artifactHash === change.artifactHash,
    );

  if (latestApprovalForArtifact?.decision === 'approve') {
    const proposal = findProposal(state, latestApprovalForArtifact.proposalId);
    return {
      status: 'approved',
      baselineKey: change.baselineKey,
      artifactHash: change.artifactHash,
      proposal,
      approval: latestApprovalForArtifact,
      supersededApprovals,
    };
  }

  const reason = latestApprovalForArtifact
    ? latestApprovalForArtifact.decision === 'reject'
      ? 'rejected'
      : 'changes-requested'
    : supersededApprovals.length > 0
      ? 'artifact-replaced'
      : 'no-approval';

  return {
    status: 'unapproved',
    baselineKey: change.baselineKey,
    artifactHash: change.artifactHash,
    reason,
    ...(currentProposal ? { currentProposal } : {}),
    ...(latestApprovalForArtifact ? { latestApprovalForArtifact } : {}),
    supersededApprovals,
  };
}

export function recordSnapshotReview(
  state: BaselineGovernanceState,
  review: SnapshotReview,
): SnapshotReview {
  state.reviews.push(review);
  return review;
}
