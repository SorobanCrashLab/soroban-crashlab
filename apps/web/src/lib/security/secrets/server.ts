/**
 * Demo-only secret metadata store.
 *
 * This module exists so the settings API can be type-checked and exercised in
 * mock mode. It does NOT store secret values and must not be used in
 * production; a real deployment needs a managed secret store with encryption,
 * audit logging and access control.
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
  /** Accepted only to mirror the real API shape; never persisted here. */
  value: string;
}): Promise<SecretMetadata> {
  const metadata: SecretMetadata = {
    tenantId: input.tenantId,
    integrationId: input.integrationId,
    name: input.name,
    createdAt: new Date().toISOString(),
    version: 1,
  };
  demoSecrets.set(`${input.tenantId}:${input.integrationId}:${input.name}`, metadata);
  return metadata;
}
