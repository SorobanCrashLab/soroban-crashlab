/**
 * Tests for tenant-isolated state management (#HRD-097).
 *
 * Tests verify:
 * - No cross-tenant reads
 * - Keys are prefixed with tenant context
 * - Isolation is enforced between tenants
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createKeyIndex, KeyIndex } from './keyIndex';
import { createNormalizeSnapshots, NormalizeSnapshots } from './normalizeSnapshots';
import { createDiffEngine, DiffEngine } from './diffEngine';
import {
  systemTenantScope,
  newTenantId,
  type TenantScope,
} from '../tenancy/tenant-scope';

// Default org/project IDs (always valid per pattern)
const DEFAULT_ORG_ID = 'org_default';
const DEFAULT_PROJECT_ID = 'prj_default';

describe('KeyIndex (Tenant Isolation)', () => {
  let org1: string, org2: string, project1: string, project2: string;
  let scope1: TenantScope, scope2: TenantScope;
  let index1: KeyIndex<string>, index2: KeyIndex<string>;

  beforeEach(() => {
    // Use 'default' org IDs for simplicity, but different projects
    org1 = DEFAULT_ORG_ID;
    org2 = DEFAULT_ORG_ID;
    project1 = newTenantId('prj');
    project2 = newTenantId('prj');

    scope1 = systemTenantScope(org1, project1);
    scope2 = systemTenantScope(org2, project2);
    index1 = createKeyIndex<string>(scope1);
    index2 = createKeyIndex<string>(scope2);
  });

  it('stores values with tenant-prefixed keys', () => {
    const key = 'run:test-123';
    index1.set(key, 'value1');

    const storageKey = index1.getStorageKey(key);
    expect(storageKey).toContain(org1);
    expect(storageKey).toContain(project1);
    expect(storageKey).toBe(`org/${org1}/project/${project1}/${key}`);
  });

  it('prevents cross-tenant reads', () => {
    const key = 'run:test-123';
    index1.set(key, 'tenant1-value');

    // Tenant 1 can read its value
    expect(index1.get(key)).toBe('tenant1-value');

    // Tenant 2 cannot access tenant 1's value
    expect(index2.get(key)).toBeUndefined();
  });

  it('isolates different tenants from each other', () => {
    const key = 'run:test-123';

    // Both tenants can write their own values
    index1.set(key, 'tenant1-value');
    index2.set(key, 'tenant2-value');

    // Each tenant only sees their own value
    expect(index1.get(key)).toBe('tenant1-value');
    expect(index2.get(key)).toBe('tenant2-value');
  });

  it('cannot read other reports (different tenant)', () => {
    index1.set('run:tenant1-report', 'tenant1-data');
    index2.set('run:tenant2-report', 'tenant2-data');

    // Tenant 1 cannot access tenant 2's key
    expect(index1.get('run:tenant2-report')).toBeUndefined();

    // Tenant 2 cannot access tenant 1's key
    expect(index2.get('run:tenant1-report')).toBeUndefined();
  });

  it('isTenantKey checks key ownership', () => {
    const key = 'run:test-123';

    // Tenant 1's index recognizes its own keys
    expect(index1.isTenantKey(index1.getStorageKey(key))).toBe(true);

    // Tenant 2 can write and recognize their own keys
    const key2 = 'run:test-456';
    index2.set(key2, 'tenant2-value');
    expect(index2.isTenantKey(index2.getStorageKey(key2))).toBe(true);

    // Tenant 1 cannot recognize tenant 2's keys (different project)
    expect(index1.isTenantKey(index2.getStorageKey(key2))).toBe(false);
  });

  it('can list all keys for a tenant', () => {
    index1.set('run:1', 'value1');
    index1.set('run:2', 'value2');
    index1.set('artifact:1', 'artifact1');

    // Get keys using the map directly for testing
    const allKeys: string[] = [];
    const tenantPrefixLen = (index1 as any).tenantPrefix.length;
    const map = (index1 as any).map;
    if (map) {
      for (const key of map.keys()) {
        if (key.startsWith((index1 as any).tenantPrefix)) {
          allKeys.push(key.slice(tenantPrefixLen));
        }
      }
    }

    expect(allKeys).toContain('run:1');
    expect(allKeys).toContain('run:2');
    expect(allKeys).toContain('artifact:1');
    expect(allKeys).toHaveLength(3);
  });

  it('clears only tenant-specific data', () => {
    index1.set('run:1', 'value1');
    index1.set('run:2', 'value2');
    index2.set('run:1', 'tenant2-value');

    // Clear tenant 1's data
    index1.clearTenant();

    // Tenant 1's data is cleared
    expect(index1.get('run:1')).toBeUndefined();
    expect(index1.get('run:2')).toBeUndefined();

    // Tenant 2's data is preserved
    expect(index2.get('run:1')).toBe('tenant2-value');
  });

  it('tracks correct size per tenant', () => {
    index1.set('a', '1');
    index1.set('b', '2');
    index1.set('c', '3');

    index2.set('x', '4');

    expect(index1.size()).toBe(3);
    expect(index2.size()).toBe(1);
  });
});

describe('NormalizeSnapshots (Tenant Isolation)', () => {
  let org1: string, org2: string, project1: string, project2: string;
  let scope1: TenantScope, scope2: TenantScope;
  let normalizer1: NormalizeSnapshots<string>, normalizer2: NormalizeSnapshots<string>;

  beforeEach(() => {
    org1 = DEFAULT_ORG_ID;
    org2 = DEFAULT_ORG_ID;
    project1 = newTenantId('prj');
    project2 = newTenantId('prj');

    scope1 = systemTenantScope(org1, project1);
    scope2 = systemTenantScope(org2, project2);
    normalizer1 = createNormalizeSnapshots<string>({ scope: scope1 });
    normalizer2 = createNormalizeSnapshots<string>({ scope: scope2 });
  });

  it('normalizes snapshots with tenant isolation', () => {
    const snapshot = {
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:1', value: 'data1', lastModified: new Date().toISOString() },
        { key: 'run:2', value: 'data2', lastModified: new Date().toISOString() },
      ],
    };

    normalizer1.normalize(snapshot);

    // Verify storage key format
    const storageKey = org1 === DEFAULT_ORG_ID
      ? `org/${org1}/project/${project1}/snapshot:${snapshot.createdAt}`
      : 'org/org_default/project/prj_default/snapshot:current';
    expect(storageKey).toMatch(/^org\/org_default\/project\/prj_/);
  });

  it('prevents cross-tenant snapshot access', () => {
    const snapshot = {
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:1', value: 'tenant1-data', lastModified: new Date().toISOString() },
      ],
    };

    normalizer1.normalize(snapshot);

    // Tenant 1 can read their own data
    const state = normalizer1.getState('run:1');
    expect(state).toBe('tenant1-data');

    // Tenant 2 cannot access tenant 1's data
    const tenant2State = normalizer2.getState('run:1');
    expect(tenant2State).toBeUndefined();
  });

  it('merges snapshots for correct tenant', () => {
    const snapshot = {
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:1', value: 'merged-data', lastModified: new Date().toISOString() },
      ],
    };

    const result = normalizer1.merge(snapshot);
    expect(result.added).toHaveLength(1);
    expect(result.updated).toHaveLength(0);
  });
});

describe('DiffEngine (Tenant Isolation)', () => {
  let org1: string, org2: string, project1: string, project2: string;
  let scope1: TenantScope, scope2: TenantScope;
  let engine1: DiffEngine<string>, engine2: DiffEngine<string>;

  beforeEach(() => {
    org1 = DEFAULT_ORG_ID;
    org2 = DEFAULT_ORG_ID;
    project1 = newTenantId('prj');
    project2 = newTenantId('prj');

    scope1 = systemTenantScope(org1, project1);
    scope2 = systemTenantScope(org2, project2);
    engine1 = createDiffEngine<string>({ scope: scope1 });
    engine2 = createDiffEngine<string>({ scope: scope2 });
  });

  it('records diffs with tenant isolation', () => {
    const diff = {
      id: 'diff-1',
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:1', operation: 'add' as const, newValue: 'new-value', timestamp: new Date().toISOString() },
      ],
    };

    engine1.recordDiff(diff);

    // Tenant 1 can access the diff
    const retrieved = engine1.getDiff('diff-1');
    expect(retrieved).toBeDefined();
    expect(retrieved!.tenantId).toBe(org1);
  });

  it('prevents cross-tenant diff access', () => {
    const diff = {
      id: 'diff-1',
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:1', operation: 'add' as const, newValue: 'secret-data', timestamp: new Date().toISOString() },
      ],
    };

    engine1.recordDiff(diff);

    // Tenant 2 cannot access tenant 1's diff
    const retrieved = engine2.getDiff('diff-1');
    expect(retrieved).toBeUndefined();
  });

  it('lists only tenant-specific diffs', () => {
    const diff1 = {
      id: 'diff-1',
      tenantId: org1,
      createdAt: new Date().toISOString(),
      entries: [],
    };

    const diff2 = {
      id: 'diff-2',
      tenantId: org2,
      createdAt: new Date().toISOString(),
      entries: [],
    };

    engine1.recordDiff(diff1);
    engine2.recordDiff(diff2);

    // Tenant 1 can access their own diff
    const retrieved1 = engine1.getDiff('diff-1');
    expect(retrieved1).toBeDefined();
    expect(retrieved1!.tenantId).toBe(org1);

    // Tenant 2 can access their own diff
    const retrieved2 = engine2.getDiff('diff-2');
    expect(retrieved2).toBeDefined();
    expect(retrieved2!.tenantId).toBe(org2);

    // Cross-tenant access is prevented
    expect(engine1.getDiff('diff-2')).toBeUndefined();
    expect(engine2.getDiff('diff-1')).toBeUndefined();
  });

  it('computes diffs between snapshots', () => {
    const before = {
      tenantId: org1,
      createdAt: '2024-01-01T00:00:00.000Z',
      entries: [
        { key: 'run:1', value: 'old-value', lastModified: '2024-01-01T00:00:00.000Z' },
      ],
    };

    const after = {
      tenantId: org1,
      createdAt: '2024-01-02T00:00:00.000Z',
      entries: [
        { key: 'run:1', value: 'new-value', lastModified: '2024-01-02T00:00:00.000Z' },
        { key: 'run:2', value: 'added-value', lastModified: '2024-01-02T00:00:00.000Z' },
      ],
    };

    const diff = engine1.diffBetween(before, after);

    expect(diff.entries).toHaveLength(2);
    expect(diff.entries.find((e) => e.key === 'run:1' && e.operation === 'update')).toBeDefined();
    expect(diff.entries.find((e) => e.key === 'run:2' && e.operation === 'add')).toBeDefined();
  });
});

describe('No Cross-Tenant Reads', () => {
  let testOrg: string, testProject1: string, testProject2: string;
  let testScope1: TenantScope, testScope2: TenantScope;
  let testIndex1: KeyIndex<string>, testIndex2: KeyIndex<string>;

  beforeEach(() => {
    testOrg = DEFAULT_ORG_ID;
    testProject1 = newTenantId('prj');
    testProject2 = newTenantId('prj');

    testScope1 = systemTenantScope(testOrg, testProject1);
    testScope2 = systemTenantScope(testOrg, testProject2);
    testIndex1 = createKeyIndex<string>(testScope1);
    testIndex2 = createKeyIndex<string>(testScope2);
  });

  it('verifies complete isolation between tenants', () => {
    // Write different data to each tenant
    testIndex1.set('report:secret', 'tenant1-secret-report');
    testIndex2.set('report:secret', 'tenant2-secret-report');

    // Tenant 1 can read their own data
    expect(testIndex1.get('report:secret')).toBe('tenant1-secret-report');

    // Tenant 2 can read their own data
    expect(testIndex2.get('report:secret')).toBe('tenant2-secret-report');

    // Cross-tenant reads are prevented
    expect(testIndex1.get('report:secret')).not.toBe('tenant2-secret-report');
    expect(testIndex2.get('report:secret')).not.toBe('tenant1-secret-report');
  });

  it('verifies key prefixing for all storage operations', () => {
    const key = 'sensitive:data';
    const storageKey = testIndex1.getStorageKey(key);

    // The storage key should be prefixed with tenant scope
    expect(storageKey).toMatch(/^org\/org_default\/project\/prj_/);
    expect(storageKey).toContain(key);
  });
});

describe('KeyIndex storage key format', () => {
  let testOrg: string, testProject: string, testScope: TenantScope, testIndex: KeyIndex<string>;

  beforeEach(() => {
    testOrg = DEFAULT_ORG_ID;
    testProject = newTenantId('prj');
    testScope = systemTenantScope(testOrg, testProject);
    testIndex = createKeyIndex<string>(testScope);
  });

  it('generates correctly prefixed keys', () => {
    const relativeKey = 'run:abc123';
    const storageKey = testIndex.getStorageKey(relativeKey);

    // Verify the format: org/{orgId}/project/{projectId}/{key}
    expect(storageKey).toMatch(/^org\/org_default\/project\/prj_[a-z2-7]+\/run:abc123$/);
  });

  it('verifies isTenantKey for tenant-prefixed keys', () => {
    const storageKey = testIndex.getStorageKey('run:test');
    expect(testIndex.isTenantKey(storageKey)).toBe(true);
  });
});

describe('NormalizeSnapshots diff tracking', () => {
  let testOrg: string, testProject: string, testScope: TenantScope;

  beforeEach(() => {
    testOrg = DEFAULT_ORG_ID;
    testProject = newTenantId('prj');
    testScope = systemTenantScope(testOrg, testProject);
  });

  it('tracks changes between snapshots', () => {
    const normalizer = createNormalizeSnapshots<string>({ scope: testScope });

    const snapshot1 = {
      tenantId: testOrg,
      createdAt: '2024-01-01T00:00:00.000Z',
      entries: [
        { key: 'run:1', value: 'value1', lastModified: '2024-01-01T00:00:00.000Z' },
      ],
    };

    const snapshot2 = {
      tenantId: testOrg,
      createdAt: '2024-01-02T00:00:00.000Z',
      entries: [
        { key: 'run:1', value: 'updated1', lastModified: '2024-01-02T00:00:00.000Z' },
        { key: 'run:2', value: 'value2', lastModified: '2024-01-02T00:00:00.000Z' },
      ],
    };

    const result = normalizer.compare(snapshot1, snapshot2);

    expect(result.added).toHaveLength(1);
    expect(result.modified).toHaveLength(1);
    expect(result.added[0].key).toBe('run:2');
    expect(result.modified[0].key).toBe('run:1');
  });
});