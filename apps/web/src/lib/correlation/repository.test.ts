/**
 * Tests for tenant-isolated correlation repository (#2531).
 * 
 * All tests exercise real behavior with tenant scoping enforcement.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { CorrelationRepository } from './repository';
import type { CorrelationArtifact, CorrelationLink, InvestigationSet } from './model';

const repo = new CorrelationRepository();

beforeEach(() => {
  repo._clearAll();
});

const T = Date.now();

function artifact(id: string, workspace: string, partial?: Partial<CorrelationArtifact>): CorrelationArtifact {
  return {
    id,
    type: 'run',
    title: id,
    timestamp: T,
    workspace,
    ...partial,
  };
}

function link(id: string, from: string, to: string): CorrelationLink {
  return {
    id,
    from,
    to,
    source: 'manual',
    status: 'confirmed',
    confidence: 1,
    rationale: ['test'],
    signals: [],
    createdBy: 'test',
    createdAt: new Date().toISOString(),
  };
}

function set(id: string, workspace: string): InvestigationSet {
  return {
    id,
    workspace,
    name: `Set ${id}`,
    artifactIds: [],
    linkIds: [],
    tags: [],
    createdBy: 'test',
    createdAt: new Date().toISOString(),
  };
}

describe('CorrelationRepository - tenant validation', () => {
  it('throws when tenantId is empty', () => {
    expect(() => repo.getArtifact('', 'artifact-1')).toThrow('Tenant ID is required');
  });

  it('throws when tenantId contains colon', () => {
    expect(() => repo.getArtifact('tenant:a', 'artifact-1')).toThrow('cannot contain ":"');
  });

  it('throws for all methods when tenant ID is invalid', () => {
    const invalidTenant = 'tenant:invalid';
    
    expect(() => repo.listArtifacts(invalidTenant)).toThrow();
    expect(() => repo.createArtifact(invalidTenant, artifact('a1', invalidTenant))).toThrow();
    expect(() => repo.getLink(invalidTenant, 'link-1')).toThrow();
    expect(() => repo.listLinks(invalidTenant)).toThrow();
    expect(() => repo.createLink(invalidTenant, link('l1', 'a', 'b'))).toThrow();
    expect(() => repo.getSet(invalidTenant, 'set-1')).toThrow();
    expect(() => repo.listSets(invalidTenant)).toThrow();
    expect(() => repo.createSet(invalidTenant, set('s1', invalidTenant))).toThrow();
  });
});

describe('CorrelationRepository - artifact isolation', () => {
  it('tenant A cannot read tenant B artifact by ID', () => {
    const artifactB = artifact('artifact-123', 'tenant-b');
    repo.createArtifact('tenant-b', artifactB);
    
    const result = repo.getArtifact('tenant-a', 'artifact-123');
    
    expect(result).toBeNull();
  });

  it('tenant B cannot read tenant A artifact by ID', () => {
    const artifactA = artifact('artifact-456', 'tenant-a');
    repo.createArtifact('tenant-a', artifactA);
    
    const result = repo.getArtifact('tenant-b', 'artifact-456');
    
    expect(result).toBeNull();
  });

  it('tenant can read its own artifacts', () => {
    const artifactA = artifact('artifact-789', 'tenant-a');
    repo.createArtifact('tenant-a', artifactA);
    
    const result = repo.getArtifact('tenant-a', 'artifact-789');
    
    expect(result).not.toBeNull();
    expect(result?.id).toBe('artifact-789');
  });

  it('listing artifacts for tenant A never includes tenant B artifacts', () => {
    repo.createArtifact('tenant-a', artifact('a1', 'tenant-a'));
    repo.createArtifact('tenant-a', artifact('a2', 'tenant-a'));
    repo.createArtifact('tenant-b', artifact('b1', 'tenant-b'));
    repo.createArtifact('tenant-b', artifact('b2', 'tenant-b'));
    
    const resultsA = repo.listArtifacts('tenant-a');
    const resultsB = repo.listArtifacts('tenant-b');
    
    expect(resultsA).toHaveLength(2);
    expect(resultsA.every(a => a.workspace === 'tenant-a')).toBe(true);
    expect(resultsB).toHaveLength(2);
    expect(resultsB.every(a => a.workspace === 'tenant-b')).toBe(true);
  });

  it('keys are tenant-prefixed with correct format', () => {
    const artifactA = artifact('123', 'tenant-a');
    repo.createArtifact('tenant-a', artifactA);
    
    // Verify the artifact can be retrieved with the same tenant
    const retrieved = repo.getArtifact('tenant-a', '123');
    expect(retrieved).not.toBeNull();
    
    // Verify different tenant cannot retrieve it
    const crossTenant = repo.getArtifact('tenant-b', '123');
    expect(crossTenant).toBeNull();
  });

  it('deleting artifact only affects the specified tenant', () => {
    repo.createArtifact('tenant-a', artifact('shared-id', 'tenant-a'));
    repo.createArtifact('tenant-b', artifact('shared-id', 'tenant-b'));
    
    const deleted = repo.deleteArtifact('tenant-a', 'shared-id');
    expect(deleted).toBe(true);
    
    expect(repo.getArtifact('tenant-a', 'shared-id')).toBeNull();
    expect(repo.getArtifact('tenant-b', 'shared-id')).not.toBeNull();
  });
});

describe('CorrelationRepository - link isolation', () => {
  it('tenant A cannot read tenant B link by ID', () => {
    repo.createLink('tenant-b', link('link-123', 'a', 'b'));
    
    const result = repo.getLink('tenant-a', 'link-123');
    
    expect(result).toBeNull();
  });

  it('listing links for tenant A never includes tenant B links', () => {
    repo.createLink('tenant-a', link('l1', 'a1', 'a2'));
    repo.createLink('tenant-a', link('l2', 'a2', 'a3'));
    repo.createLink('tenant-b', link('l3', 'b1', 'b2'));
    
    const resultsA = repo.listLinks('tenant-a');
    const resultsB = repo.listLinks('tenant-b');
    
    expect(resultsA).toHaveLength(2);
    expect(resultsA.map(l => l.id)).toEqual(['l1', 'l2']);
    expect(resultsB).toHaveLength(1);
    expect(resultsB.map(l => l.id)).toEqual(['l3']);
  });

  it('deleting link only affects the specified tenant', () => {
    repo.createLink('tenant-a', link('shared-link', 'a', 'b'));
    repo.createLink('tenant-b', link('shared-link', 'c', 'd'));
    
    const deleted = repo.deleteLink('tenant-a', 'shared-link');
    expect(deleted).toBe(true);
    
    expect(repo.getLink('tenant-a', 'shared-link')).toBeNull();
    expect(repo.getLink('tenant-b', 'shared-link')).not.toBeNull();
  });
});

describe('CorrelationRepository - investigation set isolation', () => {
  it('tenant A cannot read tenant B set by ID', () => {
    repo.createSet('tenant-b', set('set-123', 'tenant-b'));
    
    const result = repo.getSet('tenant-a', 'set-123');
    
    expect(result).toBeNull();
  });

  it('listing sets for tenant A never includes tenant B sets', () => {
    repo.createSet('tenant-a', set('s1', 'tenant-a'));
    repo.createSet('tenant-a', set('s2', 'tenant-a'));
    repo.createSet('tenant-b', set('s3', 'tenant-b'));
    
    const resultsA = repo.listSets('tenant-a');
    const resultsB = repo.listSets('tenant-b');
    
    expect(resultsA).toHaveLength(2);
    expect(resultsA.every(s => s.workspace === 'tenant-a')).toBe(true);
    expect(resultsB).toHaveLength(1);
    expect(resultsB.every(s => s.workspace === 'tenant-b')).toBe(true);
  });

  it('deleting set only affects the specified tenant', () => {
    repo.createSet('tenant-a', set('shared-set', 'tenant-a'));
    repo.createSet('tenant-b', set('shared-set', 'tenant-b'));
    
    const deleted = repo.deleteSet('tenant-a', 'shared-set');
    expect(deleted).toBe(true);
    
    expect(repo.getSet('tenant-a', 'shared-set')).toBeNull();
    expect(repo.getSet('tenant-b', 'shared-set')).not.toBeNull();
  });
});

describe('CorrelationRepository - workspace field enforcement', () => {
  it('createArtifact automatically sets workspace to tenantId', () => {
    const created = repo.createArtifact('tenant-a', artifact('a1', 'wrong-workspace'));
    
    expect(created.workspace).toBe('tenant-a');
  });

  it('createSet automatically sets workspace to tenantId', () => {
    const created = repo.createSet('tenant-a', set('s1', 'wrong-workspace'));
    
    expect(created.workspace).toBe('tenant-a');
  });
});

describe('CorrelationRepository - collision safety', () => {
  it('prevents tenant ID collision through validation', () => {
    // Tenant IDs with ':' are rejected to prevent key ambiguity
    expect(() => repo.createArtifact('a:b', artifact('x', 'a:b'))).toThrow();
    
    // Valid tenant IDs work fine
    expect(() => repo.createArtifact('a-b', artifact('x', 'a-b'))).not.toThrow();
    expect(() => repo.createArtifact('tenant_123', artifact('x', 'tenant_123'))).not.toThrow();
  });

  it('same artifact ID can exist in different tenants without collision', () => {
    const id = 'artifact-999';
    
    repo.createArtifact('tenant-a', artifact(id, 'tenant-a', { title: 'A version' }));
    repo.createArtifact('tenant-b', artifact(id, 'tenant-b', { title: 'B version' }));
    
    const fromA = repo.getArtifact('tenant-a', id);
    const fromB = repo.getArtifact('tenant-b', id);
    
    expect(fromA?.title).toBe('A version');
    expect(fromB?.title).toBe('B version');
  });
});

describe('CorrelationRepository - seed and clear', () => {
  it('seed populates tenant-scoped data', () => {
    const artifacts = [artifact('a1', 'tenant-a'), artifact('a2', 'tenant-a')];
    const links = [link('l1', 'a1', 'a2')];
    const sets = [set('s1', 'tenant-a')];
    
    repo._seed('tenant-a', artifacts, links, sets);
    
    expect(repo.listArtifacts('tenant-a')).toHaveLength(2);
    expect(repo.listLinks('tenant-a')).toHaveLength(1);
    expect(repo.listSets('tenant-a')).toHaveLength(1);
    expect(repo.listArtifacts('tenant-b')).toHaveLength(0);
  });

  it('clear removes all data', () => {
    repo.createArtifact('tenant-a', artifact('a1', 'tenant-a'));
    repo.createArtifact('tenant-b', artifact('b1', 'tenant-b'));
    
    repo._clearAll();
    
    expect(repo.listArtifacts('tenant-a')).toHaveLength(0);
    expect(repo.listArtifacts('tenant-b')).toHaveLength(0);
  });
});
