/**
 * Cross-artifact correlation model (#2304).
 */

export type ArtifactType = 'run' | 'trace' | 'log' | 'state_diff' | 'artifact' | 'reproducer' | 'issue' | 'incident';

export const ARTIFACT_TYPES: ArtifactType[] = ['run', 'trace', 'log', 'state_diff', 'artifact', 'reproducer', 'issue', 'incident'];

export interface CorrelationArtifact {
  id: string;
  type: ArtifactType;
  title: string;
  /** Epoch ms the artifact was produced. */
  timestamp: number;
  workspace: string;
  /** Metadata used for automatic correlation. All optional. */
  runId?: string;
  traceId?: string;
  signature?: string;
  commit?: string;
  env?: string;
  contentHash?: string;
  /** Restricted artifacts are redacted for viewers without access. */
  restricted?: boolean;
}

export type SignalKind = 'run_id' | 'trace_id' | 'content_hash' | 'signature' | 'commit_env' | 'time_proximity';

export interface Signal {
  kind: SignalKind;
  /** Contribution in 0..1 before noisy-OR combination. */
  weight: number;
  /** Human-readable explanation. */
  reason: string;
}

export type LinkStatus = 'suggested' | 'confirmed' | 'rejected';

export interface CorrelationLink {
  id: string;
  from: string;
  to: string;
  workspace?: string;
  source: 'manual' | 'suggested';
  status: LinkStatus;
  confidence: number;
  rationale: string[];
  /** Signal kinds that produced a suggestion (used by the feedback loop). */
  signals: SignalKind[];
  createdBy: string;
  createdAt: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  workspace?: string;
  action: 'link_created' | 'link_confirmed' | 'link_rejected' | 'link_removed' | 'set_created' | 'set_updated';
  linkId?: string;
  setId?: string;
}

export interface InvestigationSet {
  id: string;
  workspace?: string;
  name: string;
  artifactIds: string[];
  linkIds: string[];
  tags: string[];
  createdBy: string;
  createdAt: string;
}

/** Stable pair key independent of direction. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export class TenantIsolationError extends Error {
  readonly code: 'INVALID_TENANT' | 'CROSS_TENANT_ACCESS';

  constructor(message: string, code: 'INVALID_TENANT' | 'CROSS_TENANT_ACCESS' = 'CROSS_TENANT_ACCESS') {
    super(message);
    this.name = 'TenantIsolationError';
    this.code = code;
  }
}

const VALID_TENANT_ID = /^[A-Za-z0-9._-]+$/;

/** Validate a tenant/workspace identifier so it cannot spoof or traverse prefixes. */
export function assertValidTenantId(tenantId: string): string {
  const trimmed = typeof tenantId === 'string' ? tenantId.trim() : '';
  if (!trimmed || !VALID_TENANT_ID.test(trimmed)) {
    throw new TenantIsolationError(
      `Invalid tenant identifier "${String(tenantId)}": must be non-empty alphanumeric/._- characters.`,
      'INVALID_TENANT',
    );
  }
  return trimmed;
}

/** Build a tenant-prefixed storage key (`tenant:<tenantId>:<resourceId>`). */
export function tenantScopedKey(tenantId: string, resourceId: string): string {
  const safeTenant = assertValidTenantId(tenantId);
  const safeResource = typeof resourceId === 'string' ? resourceId.trim() : '';
  if (!safeResource) {
    throw new TenantIsolationError('Resource identifier must be non-empty.', 'INVALID_TENANT');
  }
  return `tenant:${safeTenant}:${safeResource}`;
}

/** Parse a tenant-prefixed storage key into its tenant and resource IDs. */
export function parseTenantScopedKey(key: string): { tenantId: string; resourceId: string } | null {
  if (!key.startsWith('tenant:')) return null;
  const secondColon = key.indexOf(':', 'tenant:'.length);
  if (secondColon === -1) return null;
  const tenantId = key.slice('tenant:'.length, secondColon);
  const resourceId = key.slice(secondColon + 1);
  if (!tenantId || !resourceId || !VALID_TENANT_ID.test(tenantId)) return null;
  return { tenantId, resourceId };
}
