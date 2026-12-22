/**
 * Tenant-isolated correlation repository (#2531).
 * 
 * Every method requires tenantId as a non-optional first argument. Storage keys
 * are tenant-prefixed to enforce isolation. Cross-tenant reads return not-found.
 */

import type { CorrelationArtifact, CorrelationLink, InvestigationSet } from './model';

/**
 * Validates tenant ID to prevent key collision.
 * Rejects tenant IDs containing ':' which could cause ambiguity in key prefixes.
 */
function validateTenantId(tenantId: string): void {
  if (!tenantId || tenantId.trim() === '') {
    throw new Error('Tenant ID is required and cannot be empty');
  }
  if (tenantId.includes(':')) {
    throw new Error('Tenant ID cannot contain ":" character (reserved for key prefixing)');
  }
}

/**
 * Generates a collision-safe storage key with tenant prefix.
 * Format: corr:{tenantId}:{type}:{id}
 */
function makeKey(tenantId: string, type: 'artifact' | 'link' | 'set', id: string): string {
  return `corr:${tenantId}:${type}:${id}`;
}

/**
 * Extracts tenant ID from a storage key.
 * Returns null if the key doesn't match the expected format.
 */
function extractTenantId(key: string): string | null {
  const match = key.match(/^corr:([^:]+):/);
  return match ? match[1] : null;
}

/**
 * In-memory storage for tenant-scoped correlation data.
 * Keys are tenant-prefixed for isolation.
 */
const storage = {
  artifacts: new Map<string, CorrelationArtifact>(),
  links: new Map<string, CorrelationLink>(),
  sets: new Map<string, InvestigationSet>(),
};

/**
 * Tenant-scoped correlation repository.
 * All methods require explicit tenantId parameter.
 */
export class CorrelationRepository {
  /**
   * Retrieves an artifact by ID, scoped to the tenant.
   * Returns null if not found or if the artifact belongs to a different tenant.
   */
  getArtifact(tenantId: string, artifactId: string): CorrelationArtifact | null {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'artifact', artifactId);
    return storage.artifacts.get(key) ?? null;
  }

  /**
   * Lists all artifacts for the tenant.
   */
  listArtifacts(tenantId: string): CorrelationArtifact[] {
    validateTenantId(tenantId);
    const prefix = `corr:${tenantId}:artifact:`;
    const results: CorrelationArtifact[] = [];
    
    for (const [key, artifact] of storage.artifacts.entries()) {
      if (key.startsWith(prefix)) {
        results.push(artifact);
      }
    }
    
    return results.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Creates a new artifact for the tenant.
   * Automatically sets the workspace field to match the tenant.
   */
  createArtifact(tenantId: string, artifact: Omit<CorrelationArtifact, 'id' | 'workspace'> & { id: string }): CorrelationArtifact {
    validateTenantId(tenantId);
    
    const fullArtifact: CorrelationArtifact = {
      ...artifact,
      workspace: tenantId,
    };
    
    const key = makeKey(tenantId, 'artifact', artifact.id);
    storage.artifacts.set(key, fullArtifact);
    
    return fullArtifact;
  }

  /**
   * Deletes an artifact by ID, scoped to the tenant.
   * Returns true if deleted, false if not found.
   */
  deleteArtifact(tenantId: string, artifactId: string): boolean {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'artifact', artifactId);
    return storage.artifacts.delete(key);
  }

  /**
   * Retrieves a link by ID, scoped to the tenant.
   * Returns null if not found or if the link belongs to a different tenant.
   */
  getLink(tenantId: string, linkId: string): CorrelationLink | null {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'link', linkId);
    return storage.links.get(key) ?? null;
  }

  /**
   * Lists all links for the tenant.
   */
  listLinks(tenantId: string): CorrelationLink[] {
    validateTenantId(tenantId);
    const prefix = `corr:${tenantId}:link:`;
    const results: CorrelationLink[] = [];
    
    for (const [key, link] of storage.links.entries()) {
      if (key.startsWith(prefix)) {
        results.push(link);
      }
    }
    
    return results.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Creates a new link for the tenant.
   */
  createLink(tenantId: string, link: Omit<CorrelationLink, 'id'> & { id: string }): CorrelationLink {
    validateTenantId(tenantId);
    
    const fullLink: CorrelationLink = { ...link };
    const key = makeKey(tenantId, 'link', link.id);
    storage.links.set(key, fullLink);
    
    return fullLink;
  }

  /**
   * Deletes a link by ID, scoped to the tenant.
   * Returns true if deleted, false if not found.
   */
  deleteLink(tenantId: string, linkId: string): boolean {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'link', linkId);
    return storage.links.delete(key);
  }

  /**
   * Retrieves an investigation set by ID, scoped to the tenant.
   * Returns null if not found or if the set belongs to a different tenant.
   */
  getSet(tenantId: string, setId: string): InvestigationSet | null {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'set', setId);
    return storage.sets.get(key) ?? null;
  }

  /**
   * Lists all investigation sets for the tenant.
   */
  listSets(tenantId: string): InvestigationSet[] {
    validateTenantId(tenantId);
    const prefix = `corr:${tenantId}:set:`;
    const results: InvestigationSet[] = [];
    
    for (const [key, set] of storage.sets.entries()) {
      if (key.startsWith(prefix)) {
        results.push(set);
      }
    }
    
    return results.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Creates a new investigation set for the tenant.
   * Automatically sets the workspace field to match the tenant.
   */
  createSet(tenantId: string, set: Omit<InvestigationSet, 'id' | 'workspace'> & { id: string }): InvestigationSet {
    validateTenantId(tenantId);
    
    const fullSet: InvestigationSet = {
      ...set,
      workspace: tenantId,
    };
    
    const key = makeKey(tenantId, 'set', set.id);
    storage.sets.set(key, fullSet);
    
    return fullSet;
  }

  /**
   * Deletes an investigation set by ID, scoped to the tenant.
   * Returns true if deleted, false if not found.
   */
  deleteSet(tenantId: string, setId: string): boolean {
    validateTenantId(tenantId);
    const key = makeKey(tenantId, 'set', setId);
    return storage.sets.delete(key);
  }

  /**
   * Clears all data for testing purposes only.
   * @internal
   */
  _clearAll(): void {
    storage.artifacts.clear();
    storage.links.clear();
    storage.sets.clear();
  }

  /**
   * Seeds the repository with test data for a specific tenant.
   * Used by tests and development seeding.
   * @internal
   */
  _seed(tenantId: string, artifacts: CorrelationArtifact[], links: CorrelationLink[], sets: InvestigationSet[]): void {
    validateTenantId(tenantId);
    
    for (const artifact of artifacts) {
      const key = makeKey(tenantId, 'artifact', artifact.id);
      storage.artifacts.set(key, { ...artifact, workspace: tenantId });
    }
    
    for (const link of links) {
      const key = makeKey(tenantId, 'link', link.id);
      storage.links.set(key, link);
    }
    
    for (const set of sets) {
      const key = makeKey(tenantId, 'set', set.id);
      storage.sets.set(key, { ...set, workspace: tenantId });
    }
  }
}

/**
 * Singleton instance for the application.
 */
export const correlationRepository = new CorrelationRepository();
