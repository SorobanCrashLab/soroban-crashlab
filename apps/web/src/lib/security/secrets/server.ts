/**
 * Demo-only secret metadata store.
 *
 * This module exists so the settings API can be type-checked and exercised in
 * mock mode. Values live only in process memory (never in metadata, never in
 * the access log) and it must not be used in production; a real deployment
 * needs a managed secret store with encryption at rest.
 *
 * All reads/writes go through `scopedSecrets({ tenantId, actor })`, which pins
 * every operation to one tenant and records an access entry (actor, tenant,
 * target, outcome — never a value) for each call, including denied ones.
 */

import type { RbacPrincipal } from '@/lib/rbac';

export interface SecretMetadata {
  tenantId: string;
  integrationId: string;
  name: string;
  createdAt: string;
  version: number;
}

const demoSecrets = new Map<string, SecretMetadata>();
const demoValues = new Map<string, string>();
const secretKey = (tenantId: string, integrationId: string, name: string) =>
  JSON.stringify([tenantId, integrationId, name]);

export async function resolveTenantId(principal: RbacPrincipal): Promise<string> {
  return principal.tenantId ?? principal.subject ?? 'demo-tenant';
}

export async function listSecretMetadata(tenantId: string): Promise<SecretMetadata[]> {
  return [...demoSecrets.values()].filter((entry) => entry.tenantId === tenantId);
}

export async function createSecret(input: {
  tenantId: string;
  integrationId: string;
  name: string;
  /** Held in process memory only; never copied into metadata or the access log. */
  value: string;
}): Promise<SecretMetadata> {
  const metadata: SecretMetadata = {
    tenantId: input.tenantId,
    integrationId: input.integrationId,
    name: input.name,
    createdAt: new Date().toISOString(),
    version: 1,
  };
  const key = secretKey(input.tenantId, input.integrationId, input.name);
  const prior = demoSecrets.get(key);
  if (prior) metadata.version = prior.version + 1;
  demoSecrets.set(key, metadata);
  demoValues.set(key, input.value);
  return metadata;
}

// ---------------------------------------------------------------------------
// Scoped access + audit trail (#2578)
// ---------------------------------------------------------------------------

export type SecretAccessAction = 'read' | 'list' | 'create';
export type SecretAccessOutcome = 'allowed' | 'denied' | 'not_found';

/** One audited access. Deliberately has no field that could carry a value. */
export interface SecretAccessRecord {
  at: string;
  actor: string;
  /** Tenant the caller is scoped to. */
  tenantId: string;
  /** Tenant the caller asked for (differs from tenantId on a cross-tenant attempt). */
  targetTenantId: string;
  action: SecretAccessAction;
  integrationId?: string;
  name?: string;
  outcome: SecretAccessOutcome;
}

export class SecretAccessDeniedError extends Error {
  constructor() {
    super('Secret access denied');
    this.name = 'SecretAccessDeniedError';
  }
}

const accessLog: SecretAccessRecord[] = [];
const MAX_ACCESS_LOG = 10_000;

function recordAccess(entry: Omit<SecretAccessRecord, 'at'>): void {
  accessLog.push({ at: new Date().toISOString(), ...entry });
  if (accessLog.length > MAX_ACCESS_LOG) accessLog.splice(0, accessLog.length - MAX_ACCESS_LOG);
}

/** Copy of the audit trail, optionally filtered to one tenant (as scope or target). */
export function listSecretAccessLog(tenantId?: string): SecretAccessRecord[] {
  return accessLog
    .filter((e) => !tenantId || e.tenantId === tenantId || e.targetTenantId === tenantId)
    .map((e) => ({ ...e }));
}

export function resetSecretStoreForTests(): void {
  demoSecrets.clear();
  demoValues.clear();
  accessLog.length = 0;
}

export interface SecretScope {
  tenantId: string;
  actor: string;
}

/** Repository pinned to one tenant; every call is audited. */
export function scopedSecrets(scope: SecretScope) {
  const base = { actor: scope.actor, tenantId: scope.tenantId };
  return {
    /** `tenantId` is the tenant the caller *claims* the secret belongs to; a mismatch is denied. */
    async read(ref: { tenantId: string; integrationId: string; name: string }): Promise<string> {
      const audit = { ...base, targetTenantId: ref.tenantId, action: 'read' as const, integrationId: ref.integrationId, name: ref.name };
      if (ref.tenantId !== scope.tenantId) {
        recordAccess({ ...audit, outcome: 'denied' });
        throw new SecretAccessDeniedError();
      }
      const value = demoValues.get(secretKey(scope.tenantId, ref.integrationId, ref.name));
      if (value === undefined) {
        recordAccess({ ...audit, outcome: 'not_found' });
        // Same error as cross-tenant so existence in other tenants is not revealed.
        throw new SecretAccessDeniedError();
      }
      recordAccess({ ...audit, outcome: 'allowed' });
      return value;
    },
    async list(): Promise<SecretMetadata[]> {
      recordAccess({ ...base, targetTenantId: scope.tenantId, action: 'list', outcome: 'allowed' });
      return listSecretMetadata(scope.tenantId);
    },
    async create(input: { integrationId: string; name: string; value: string }): Promise<SecretMetadata> {
      const metadata = await createSecret({ tenantId: scope.tenantId, ...input });
      recordAccess({ ...base, targetTenantId: scope.tenantId, action: 'create', integrationId: input.integrationId, name: input.name, outcome: 'allowed' });
      return metadata;
    },
  };
}
