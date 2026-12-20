/**
 * Tenant-isolated in-memory correlation store used by the API routes (#2304, #2531 / HRD-071).
 *
 * Every link, investigation set, and audit entry is stored under a tenant-prefixed key
 * (`tenant:<workspace>:<id>`) and every repository query requires explicit tenant scope.
 * Cross-tenant reads and writes fail closed with `TenantIsolationError`.
 */

import {
  assertValidTenantId,
  parseTenantScopedKey,
  TenantIsolationError,
  tenantScopedKey,
  type AuditEntry,
  type CorrelationArtifact,
  type CorrelationLink,
  type InvestigationSet,
} from './model';
import { redactForAccess, type AccessContext } from './engine';

const T = Date.parse('2026-01-15T10:00:00Z');

export const SEED_ARTIFACTS: CorrelationArtifact[] = [
  { id: 'run-1042', type: 'run', title: 'Fuzz run 1042 (auth)', timestamp: T, workspace: 'default', signature: 'panic:index-oob', commit: 'a1b2c3d4e5', env: 'ci-testnet' },
  { id: 'trace-7781', type: 'trace', title: 'Trace for run 1042', timestamp: T + 4_000, workspace: 'default', runId: 'run-1042', traceId: 'trace-7781' },
  { id: 'log-5521', type: 'log', title: 'runner.log lines 880-940', timestamp: T + 2_000, workspace: 'default', runId: 'run-1042', signature: 'panic:index-oob' },
  { id: 'diff-310', type: 'state_diff', title: 'Ledger state mutation (balance map)', timestamp: T + 3_000, workspace: 'default', runId: 'run-1042', restricted: true },
  { id: 'repro-88', type: 'reproducer', title: 'Minimized reproducer', timestamp: T + 60_000, workspace: 'default', contentHash: '9f86d081884c7d659a2feaa0c55ad015', signature: 'panic:index-oob' },
  { id: 'art-bundle-3', type: 'artifact', title: 'Replay bundle', timestamp: T + 90_000, workspace: 'default', contentHash: '9f86d081884c7d659a2feaa0c55ad015' },
  { id: 'run-1043', type: 'run', title: 'Fuzz run 1043 (same commit)', timestamp: T + 600_000, workspace: 'default', commit: 'a1b2c3d4e5', env: 'ci-testnet' },
  { id: 'issue-512', type: 'issue', title: 'Index out of bounds in balance map', timestamp: T + 3_600_000, workspace: 'default', signature: 'panic:index-oob' },
  { id: 'inc-14', type: 'incident', title: 'Crash spike on testnet', timestamp: T + 10_000, workspace: 'default', runId: 'run-1042' },
  { id: 'tenant-b-secret', type: 'state_diff', title: 'Tenant B secret state', timestamp: T + 11_000, workspace: 'tenant-b', restricted: true },
];

function validateAccessWorkspaces(access: AccessContext): string[] {
  if (!access.workspaces || access.workspaces.length === 0) {
    throw new TenantIsolationError('AccessContext must specify at least one tenant workspace.', 'INVALID_TENANT');
  }
  return [...new Set(access.workspaces.map((ws) => assertValidTenantId(ws)))];
}

export class TenantScopedCorrelationStore {
  readonly artifacts: CorrelationArtifact[];
  /** Stored strictly under `tenant:<workspace>:<linkId>` keys. */
  readonly links = new Map<string, CorrelationLink>();
  /** Stored strictly under `tenant:<workspace>:<setId>` keys. */
  readonly sets = new Map<string, InvestigationSet>();
  /** Stored strictly under `tenant:<workspace>:audit` keys. */
  readonly auditByTenant = new Map<string, AuditEntry[]>();

  constructor(initialArtifacts: CorrelationArtifact[] = SEED_ARTIFACTS) {
    this.artifacts = initialArtifacts.map((a) => ({
      ...a,
      workspace: assertValidTenantId(a.workspace),
    }));
  }

  // ── Artifacts ───────────────────────────────────────────────────────────────

  listArtifacts(access: AccessContext): CorrelationArtifact[] {
    const workspaces = validateAccessWorkspaces(access);
    return redactForAccess(this.artifacts, { ...access, workspaces });
  }

  /**
   * Returns raw artifacts strictly within the caller's workspaces (for internal
   * scoring where redaction must not alter weights, while keeping foreign
   * tenants completely invisible).
   */
  listRawArtifactsForAccess(access: AccessContext): CorrelationArtifact[] {
    const allowed = new Set(validateAccessWorkspaces(access));
    return this.artifacts.filter((a) => allowed.has(a.workspace));
  }

  getArtifact(id: string, access: AccessContext): CorrelationArtifact {
    const workspaces = validateAccessWorkspaces(access);
    const allowed = new Set(workspaces);
    const raw = this.artifacts.find((a) => a.id === id);
    if (!raw) {
      throw new TenantIsolationError(`Artifact "${id}" not found in tenant scope.`, 'CROSS_TENANT_ACCESS');
    }
    if (!allowed.has(raw.workspace)) {
      throw new TenantIsolationError(
        `Cross-tenant read denied for artifact "${id}".`,
        'CROSS_TENANT_ACCESS',
      );
    }
    return redactForAccess([raw], { ...access, workspaces })[0];
  }

  // ── Links (tenant-prefixed keys) ────────────────────────────────────────────

  putLink(tenantId: string, link: CorrelationLink): CorrelationLink {
    const safeTenant = assertValidTenantId(tenantId);
    const fromArtifact = this.artifacts.find((a) => a.id === link.from);
    const toArtifact = this.artifacts.find((a) => a.id === link.to);
    if (!fromArtifact || !toArtifact) {
      throw new TenantIsolationError('Cannot link unknown artifacts.', 'CROSS_TENANT_ACCESS');
    }
    if (fromArtifact.workspace !== safeTenant || toArtifact.workspace !== safeTenant) {
      throw new TenantIsolationError(
        `Cross-tenant link rejected: both endpoints must belong to tenant "${safeTenant}".`,
        'CROSS_TENANT_ACCESS',
      );
    }
    const scoped: CorrelationLink = { ...link, workspace: safeTenant };
    this.links.set(tenantScopedKey(safeTenant, scoped.id), scoped);
    return scoped;
  }

  /**
   * Read a single link by ID strictly within `access`. Throws
   * `TenantIsolationError` if the link exists in a foreign tenant.
   */
  getLink(id: string, access: AccessContext): CorrelationLink | undefined {
    const workspaces = validateAccessWorkspaces(access);
    for (const ws of workspaces) {
      const hit = this.links.get(tenantScopedKey(ws, id));
      if (hit) return hit;
    }
    // Fail closed if another tenant owns this ID
    for (const key of this.links.keys()) {
      const parsed = parseTenantScopedKey(key);
      if (parsed && parsed.resourceId === id) {
        throw new TenantIsolationError(
          `Cross-tenant read denied for link "${id}".`,
          'CROSS_TENANT_ACCESS',
        );
      }
    }
    return undefined;
  }

  listLinks(access: AccessContext): CorrelationLink[] {
    const workspaces = validateAccessWorkspaces(access);
    const allowed = new Set(workspaces);
    const visibleIds = new Set(this.listArtifacts(access).map((a) => a.id));
    const results: CorrelationLink[] = [];
    for (const [key, link] of this.links.entries()) {
      const parsed = parseTenantScopedKey(key);
      if (!parsed || !allowed.has(parsed.tenantId)) continue;
      if (visibleIds.has(link.from) && visibleIds.has(link.to)) {
        results.push(link);
      }
    }
    return results;
  }

  deleteLink(id: string, access: AccessContext): boolean {
    const workspaces = validateAccessWorkspaces(access);
    for (const ws of workspaces) {
      const key = tenantScopedKey(ws, id);
      if (this.links.has(key)) {
        this.links.delete(key);
        return true;
      }
    }
    for (const key of this.links.keys()) {
      const parsed = parseTenantScopedKey(key);
      if (parsed && parsed.resourceId === id) {
        throw new TenantIsolationError(
          `Cross-tenant delete denied for link "${id}".`,
          'CROSS_TENANT_ACCESS',
        );
      }
    }
    return false;
  }

  // ── Investigation sets (tenant-prefixed keys) ───────────────────────────────

  putSet(tenantId: string, set: InvestigationSet): InvestigationSet {
    const safeTenant = assertValidTenantId(tenantId);
    const tenantArtifactIds = new Set(
      this.artifacts.filter((a) => a.workspace === safeTenant).map((a) => a.id),
    );
    for (const artifactId of set.artifactIds) {
      if (!tenantArtifactIds.has(artifactId)) {
        throw new TenantIsolationError(
          `Cross-tenant artifact "${artifactId}" cannot be added to set in tenant "${safeTenant}".`,
          'CROSS_TENANT_ACCESS',
        );
      }
    }
    for (const linkId of set.linkIds) {
      if (!this.links.has(tenantScopedKey(safeTenant, linkId))) {
        throw new TenantIsolationError(
          `Cross-tenant or unknown link "${linkId}" cannot be added to set in tenant "${safeTenant}".`,
          'CROSS_TENANT_ACCESS',
        );
      }
    }
    const scoped: InvestigationSet = { ...set, workspace: safeTenant };
    this.sets.set(tenantScopedKey(safeTenant, scoped.id), scoped);
    return scoped;
  }

  getSet(id: string, access: AccessContext): InvestigationSet | undefined {
    const workspaces = validateAccessWorkspaces(access);
    for (const ws of workspaces) {
      const hit = this.sets.get(tenantScopedKey(ws, id));
      if (hit) return hit;
    }
    for (const key of this.sets.keys()) {
      const parsed = parseTenantScopedKey(key);
      if (parsed && parsed.resourceId === id) {
        throw new TenantIsolationError(
          `Cross-tenant read denied for investigation set "${id}".`,
          'CROSS_TENANT_ACCESS',
        );
      }
    }
    return undefined;
  }

  listSets(access: AccessContext): InvestigationSet[] {
    const allowed = new Set(validateAccessWorkspaces(access));
    const results: InvestigationSet[] = [];
    for (const [key, set] of this.sets.entries()) {
      const parsed = parseTenantScopedKey(key);
      if (parsed && allowed.has(parsed.tenantId)) {
        results.push(set);
      }
    }
    return results;
  }

  // ── Audit log (tenant-prefixed keys) ────────────────────────────────────────

  appendAudit(tenantId: string, entry: Omit<AuditEntry, 'workspace'>): AuditEntry {
    const safeTenant = assertValidTenantId(tenantId);
    const key = tenantScopedKey(safeTenant, 'audit');
    const scoped: AuditEntry = { ...entry, workspace: safeTenant };
    const list = this.auditByTenant.get(key) ?? [];
    list.push(scoped);
    this.auditByTenant.set(key, list);
    return scoped;
  }

  listAudit(access: AccessContext, limit = 100): AuditEntry[] {
    const workspaces = validateAccessWorkspaces(access);
    const entries: AuditEntry[] = [];
    for (const ws of workspaces) {
      const list = this.auditByTenant.get(tenantScopedKey(ws, 'audit'));
      if (list) entries.push(...list);
    }
    return entries.sort((a, b) => a.at.localeCompare(b.at)).slice(-limit);
  }

  /** Returns all tenant-prefixed storage keys belonging to `tenantId`. */
  keysForTenant(tenantId: string): string[] {
    const safeTenant = assertValidTenantId(tenantId);
    const prefix = `tenant:${safeTenant}:`;
    return [
      ...Array.from(this.links.keys()).filter((k) => k.startsWith(prefix)),
      ...Array.from(this.sets.keys()).filter((k) => k.startsWith(prefix)),
      ...Array.from(this.auditByTenant.keys()).filter((k) => k.startsWith(prefix)),
    ];
  }
}

export const correlationStore = new TenantScopedCorrelationStore(SEED_ARTIFACTS);

export function accessFromHeaders(headers: Headers): AccessContext & { actor: string; canWrite: boolean } {
  const role = headers.get('x-crashlab-role');
  const requested = headers
    .get('x-crashlab-workspace')
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const workspaces = requested?.length ? requested.map((ws) => assertValidTenantId(ws)) : ['default'];
  return {
    actor: headers.get('x-crashlab-user') ?? 'anonymous',
    workspaces,
    canSeeRestricted: role === 'maintainer',
    canWrite: role === 'maintainer' || role === 'responder',
  };
}
