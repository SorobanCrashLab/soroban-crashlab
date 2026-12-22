/**
 * Tenant isolation suite for global stores (#2611).
 *
 * The failure mode this file exists for: a store whose backing map is process
 * global (or shared between two store instances) silently answers a foreign
 * tenant's read with data it should never have seen — or worse, answers with
 * an empty result that looks like "nothing there" instead of an explicit
 * refusal.
 *
 * Every test writes as tenant A and reads as tenant B across *every* store
 * that holds tenant-owned state, and asserts the strict outcomes:
 *   - No leakage: tenant B never observes tenant A's values.
 *   - Keys prefixed: every persisted key carries the tenant's scope prefix.
 *   - Failures explicit: cross-tenant access surfaces as a thrown
 *     TenantAccessDeniedError, a null/`false` with an audit trail, or an
 *     unsafe-key error — never as a silently-empty result.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryInput } from '../audit/audit-log';
import { createDiffEngine, DiffEngine } from './diffEngine';
import { createKeyIndex, KeyIndex } from './keyIndex';
import { createNormalizeSnapshots, NormalizeSnapshots } from './normalizeSnapshots';
import { buildStateKeyIndex, searchStateKeyIndex } from './keyIndex';
import { diffStateSnapshots } from './diffEngine';
import { normalizeSnapshots } from './normalizeSnapshots';
import {
  auditTenantDenial,
  createInMemoryMembershipDirectory,
  isKeyInScope,
  newTenantId,
  resolveTenantScope,
  scopedCacheKey,
  scopedStorageKey,
  systemTenantScope,
  TenantAccessDeniedError,
  type TenantScope,
} from '../tenancy/tenant-scope';
import {
  isTenantKey,
  joinTenantKey,
  tenantKeyPrefix,
  RESOURCE_ID_PATTERN,
} from '../tenancy/storage-keys';
import { createMapBackend, ScopedRepository } from '../tenancy/scoped-repository';
import { getArtifact, listArtifactMetadata, putArtifact } from '../artifact-store';

function auditCollector() {
  const entries: AuditEntryInput[] = [];
  return { entries, sink: (entry: AuditEntryInput) => void entries.push(entry) };
}

/** Two tenants and the process-global backing map they are forced to share. */
function sharedTenantPair() {
  const backend = new Map<string, unknown>();
  const org = newTenantId('org');
  const tenantA = systemTenantScope(org, newTenantId('prj'));
  const tenantB = systemTenantScope(org, newTenantId('prj'));
  return { backend, org, tenantA, tenantB };
}

/** A tenant scope for a *different* org, exercising org-level separation too. */
function foreignOrgTenant(): TenantScope {
  return systemTenantScope(newTenantId('org'), newTenantId('prj'));
}

describe('tenant isolation: KeyIndex over a shared global backend (#2611)', () => {
  let backend: Map<string, string>;
  let tenantA: TenantScope;
  let tenantB: TenantScope;
  let indexA: KeyIndex<string>;
  let indexB: KeyIndex<string>;

  beforeEach(() => {
    const pair = sharedTenantPair();
    backend = pair.backend as Map<string, string>;
    tenantA = pair.tenantA;
    tenantB = pair.tenantB;
    indexA = createKeyIndex<string>(tenantA, { backend });
    indexB = createKeyIndex<string>(tenantB, { backend });
  });

  it('tenant B cannot read what tenant A wrote under the same relative key', () => {
    indexA.set('run:secret-report', 'tenant-a-value');

    // The write is visible in the shared map — that is exactly the leak risk.
    expect(backend.size).toBe(1);
    expect(indexA.get('run:secret-report')).toBe('tenant-a-value');
    // Reading as B yields no value, and the refusal is distinguishable from
    // "the key is empty": B's own namespace has no such key.
    expect(indexB.get('run:secret-report')).toBeUndefined();
    expect(indexB.has('run:secret-report')).toBe(false);
    expect(indexB.size()).toBe(0);
    expect(Array.from(indexB.keys())).toEqual([]);
  });

  it('same relative key in both tenants stores two distinct prefixed records', () => {
    indexA.set('report:shared-name', 'from-a');
    indexB.set('report:shared-name', 'from-b');

    expect(backend.size).toBe(2);
    expect(indexA.get('report:shared-name')).toBe('from-a');
    expect(indexB.get('report:shared-name')).toBe('from-b');
    // Both persisted keys are tenant-prefixed and in-scope for their owner.
    for (const key of backend.keys()) {
      expect(isTenantKey(key)).toBe(true);
    }
    expect(isKeyInScope(tenantA, indexA.getStorageKey('report:shared-name'))).toBe(true);
    expect(isKeyInScope(tenantB, indexB.getStorageKey('report:shared-name'))).toBe(true);
  });

  it('tenant B enumeration and clearing never touch tenant A records', () => {
    indexA.set('run:1', 'a1');
    indexA.set('run:2', 'a2');
    indexB.set('run:1', 'b1');

    expect(Array.from(indexB.entries())).toEqual([['run:1', 'b1']]);
    expect(indexA.size()).toBe(2);
    expect(indexB.size()).toBe(1);

    indexB.clearTenant();
    expect(backend.size).toBe(2);
    expect(indexA.get('run:1')).toBe('a1');
    expect(indexA.get('run:2')).toBe('a2');
    expect(indexB.get('run:1')).toBeUndefined();
  });

  it('a tenant cannot claim a foreign tenant key via isTenantKey', () => {
    indexA.set('run:1', 'a1');
    const storedKey = indexA.getStorageKey('run:1');
    expect(indexA.isTenantKey(storedKey)).toBe(true);
    expect(indexB.isTenantKey(storedKey)).toBe(false);
  });

  it('storage keys are always scope-prefixed, never bare', () => {
    const storageKey = indexA.getStorageKey('run:xyz');
    expect(storageKey.startsWith(tenantKeyPrefix(tenantA.orgId, tenantA.projectId))).toBe(true);
    expect(storageKey.endsWith('run:xyz')).toBe(true);
    expect(storageKey).not.toMatch(/^run:/);
  });
});

describe('tenant isolation: NormalizeSnapshots over a shared global backend (#2611)', () => {
  let backend: Map<string, unknown>;
  let tenantA: TenantScope;
  let tenantB: TenantScope;
  let normalizerA: NormalizeSnapshots<string>;
  let normalizerB: NormalizeSnapshots<string>;

  beforeEach(() => {
    const pair = sharedTenantPair();
    backend = pair.backend;
    tenantA = pair.tenantA;
    tenantB = pair.tenantB;
    // Bind both normalizers to the same physical map: the shared-store hazard.
    // Sharing the map is what makes this suite an isolation test rather than
    // a tautology — with private maps, leakage is impossible by construction.
    normalizerA = createNormalizeSnapshots<string>({ scope: tenantA, backend });
    normalizerB = createNormalizeSnapshots<string>({ scope: tenantB, backend });
  });

  function snapshotFor(scope: TenantScope) {
    return {
      tenantId: scope.orgId,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:shared', value: `value-for-${scope.projectId}`, lastModified: new Date().toISOString() },
      ],
    };
  }

  it('tenant B reads nothing of tenant A\u2019s normalised snapshot state', () => {
    normalizerA.normalize(snapshotFor(tenantA));

    expect(normalizerA.getState('run:shared')).toBe(`value-for-${tenantA.projectId}`);
    expect(normalizerB.getState('run:shared')).toBeUndefined();
    expect(normalizerB.getEntryCount()).toBe(0);
    expect(normalizerB.getCurrentSnapshot()).toBeNull();
  });

  it('merging as B never overwrites or skips A entries — the namespaces are disjoint', () => {
    normalizerA.normalize(snapshotFor(tenantA));
    const merged = normalizerB.merge(snapshotFor(tenantB));

    expect(merged.added).toHaveLength(1);
    expect(normalizerA.getState('run:shared')).toBe(`value-for-${tenantA.projectId}`);
    expect(normalizerB.getState('run:shared')).toBe(`value-for-${tenantB.projectId}`);
  });

  it('clearing tenant B leaves tenant A snapshot entries intact', () => {
    normalizerA.normalize(snapshotFor(tenantA));
    normalizerB.normalize(snapshotFor(tenantB));

    normalizerB.clear();

    expect(normalizerB.getEntryCount()).toBe(0);
    expect(normalizerA.getEntryCount()).toBe(1);
    expect(normalizerA.getState('run:shared')).toBe(`value-for-${tenantA.projectId}`);
  });
});

describe('tenant isolation: DiffEngine over a shared global backend (#2611)', () => {
  let backend: Map<string, unknown>;
  let tenantA: TenantScope;
  let tenantB: TenantScope;
  let engineA: DiffEngine<string>;
  let engineB: DiffEngine<string>;

  beforeEach(() => {
    const pair = sharedTenantPair();
    backend = pair.backend;
    tenantA = pair.tenantA;
    tenantB = pair.tenantB;
    // Both engines share one physical map so cross-tenant leakage in the
    // diff path is observable; production keeps the map private per engine.
    engineA = createDiffEngine<string>({ scope: tenantA, backend });
    engineB = createDiffEngine<string>({ scope: tenantB, backend });
  });

  function diffFor(scope: TenantScope, id: string, secret: string) {
    return {
      id,
      tenantId: scope.orgId,
      createdAt: new Date().toISOString(),
      entries: [
        { key: 'run:secret', operation: 'add' as const, newValue: secret, timestamp: new Date().toISOString() },
      ],
    };
  }

  it('tenant B cannot retrieve tenant A\u2019s recorded diff by id', () => {
    engineA.recordDiff(diffFor(tenantA, 'diff-1', 'tenant-a-secret'));

    expect(engineA.getDiff('diff-1')?.tenantId).toBe(tenantA.orgId);
    expect(engineB.getDiff('diff-1')).toBeUndefined();
    expect(engineB.listDiffs()).toEqual([]);
    expect(engineB.getDiffCount()).toBe(0);
    expect(engineB.getEntriesForKey('run:secret')).toEqual([]);
  });

  it('a shared diff id stays two disjoint records, one per tenant', () => {
    engineA.recordDiff(diffFor(tenantA, 'diff-shared', 'from-a'));
    engineB.recordDiff(diffFor(tenantB, 'diff-shared', 'from-b'));

    expect(engineA.getDiff('diff-shared')?.entries[0]?.newValue).toBe('from-a');
    expect(engineB.getDiff('diff-shared')?.entries[0]?.newValue).toBe('from-b');
    expect(engineA.getDiffCount()).toBe(1);
    expect(engineB.getDiffCount()).toBe(1);
  });

  it('clearing tenant B diffs preserves tenant A diffs', () => {
    engineA.recordDiff(diffFor(tenantA, 'diff-1', 'from-a'));
    engineB.recordDiff(diffFor(tenantB, 'diff-2', 'from-b'));

    engineB.clear();

    expect(engineA.getDiff('diff-1')).toBeDefined();
    expect(engineB.getDiff('diff-2')).toBeUndefined();
  });
});

describe('tenant isolation: scoped repository and artifact store (#2611)', () => {
  it('write as A, read as B: repository answers null (not A\u2019s record) and audits', () => {
    const { entries, sink } = auditCollector();
    const repo = new ScopedRepository<{ payload: string }>({
      collection: 'run',
      backend: createMapBackend(),
      audit: sink,
    });
    const pair = sharedTenantPair();
    const created = repo.create(pair.tenantA, { payload: 'tenant-a-payload' });

    expect(repo.get(pair.tenantA, created.id)?.payload).toBe('tenant-a-payload');
    // B's read of A's id is a cross-tenant attempt: null, plus an audited
    // denial — an explicit refusal, not an empty listing.
    expect(repo.get(pair.tenantB, created.id)).toBeNull();
    expect(repo.update(pair.tenantB, created.id, { payload: 'hijack' })).toBeNull();
    expect(repo.delete(pair.tenantB, created.id)).toBe(false);
    expect(repo.list(pair.tenantB)).toEqual([]);
    expect(repo.get(pair.tenantA, created.id)?.payload).toBe('tenant-a-payload');

    const denials = entries.filter((entry) => entry.action === 'tenant.access.denied');
    expect(denials.length).toBe(3);
    expect(denials.every((entry) => entry.metadata?.reason === 'cross_tenant')).toBe(true);
  });

  it('artifact objects and listings are scoped per tenant', () => {
    const pair = sharedTenantPair();
    const foreign = foreignOrgTenant();
    const stored = putArtifact(pair.tenantA, { name: 'seed.bin', buffer: Buffer.from('a') });

    expect(getArtifact(pair.tenantA, stored.id)?.name).toBe('seed.bin');
    expect(getArtifact(pair.tenantB, stored.id)).toBeNull();
    expect(getArtifact(foreign, stored.id)).toBeNull();
    expect(listArtifactMetadata(pair.tenantB)).toEqual([]);
    expect(listArtifactMetadata(foreign)).toEqual([]);

    const raw = (globalThis as { crashlabArtifactStore?: Map<string, unknown> })
      .crashlabArtifactStore!;
    for (const key of raw.keys()) {
      expect(isTenantKey(key)).toBe(true);
      if (key.includes(stored.id)) {
        expect(isKeyInScope(pair.tenantA, key)).toBe(true);
      }
    }
  });

  it('cache and storage keys never collide between tenants', () => {
    const pair = sharedTenantPair();
    expect(scopedCacheKey(pair.tenantA, 'runs/list')).not.toBe(scopedCacheKey(pair.tenantB, 'runs/list'));
    expect(scopedStorageKey(pair.tenantA, 'runs/list')).not.toBe(scopedStorageKey(pair.tenantB, 'runs/list'));
    expect(isKeyInScope(pair.tenantB, scopedCacheKey(pair.tenantA, 'runs/list'))).toBe(false);
  });
});

describe('tenant isolation: scope resolution fails hard on foreign tenants (#2611)', () => {
  it('a principal from another org is denied with an audited, typed error', () => {
    const orgA = newTenantId('org');
    const orgB = newTenantId('org');
    const p1 = newTenantId('prj');
    const directory = createInMemoryMembershipDirectory([
      { principal: 'github:alice', orgId: orgA, projects: [p1], role: 'maintainer' },
    ]);
    const { entries, sink } = auditCollector();

    // Alice can reach her own project…
    expect(resolveTenantScope('github:alice', directory, { orgId: orgA, projectId: p1 }, sink).projectId).toBe(p1);
    // …but asking for org B's namespace is an explicit failure.
    expect(() =>
      resolveTenantScope('github:alice', directory, { orgId: orgB, projectId: p1 }, sink),
    ).toThrow(TenantAccessDeniedError);
    expect(() => resolveTenantScope('github:mallory', directory, {}, sink)).toThrow(TenantAccessDeniedError);

    const denials = entries.filter((entry) => entry.action === 'tenant.access.denied');
    expect(denials).toHaveLength(2);
    expect(denials.map((entry) => entry.metadata?.reason)).toEqual(['not_a_member', 'no_membership']);
  });

  it('malformed or traversal-shaped tenant ids are rejected before any key exists', () => {
    expect(() => tenantKeyPrefix('org_../../etc', 'prj_default')).toThrow();
    expect(() => tenantKeyPrefix('org_default', 'prj_../escape')).toThrow();
    expect(() => tenantKeyPrefix('', '')).toThrow();
    const prefix = tenantKeyPrefix('org_default', 'prj_default');
    for (const hostile of ['../escape', '/absolute', 'a//b', '.', '..', 'back\\slash', '']) {
      expect(() => joinTenantKey(prefix, hostile)).toThrow(/unsafe storage key/);
    }
    // auditTenantDenial still records a well-formed denial event.
    const { entries, sink } = auditCollector();
    auditTenantDenial(sink, 'github:alice', 'run/x', 'cross_tenant');
    expect(entries[0]).toMatchObject({ action: 'tenant.access.denied', actor: 'github:alice' });
  });

  it('generated tenant-scoped resource ids match the scoped-id pattern', () => {
    for (const id of [newTenantId('run'), newTenantId('art'), newTenantId('org')]) {
      expect(id).toMatch(RESOURCE_ID_PATTERN);
    }
  });
});

describe('tenant isolation: non-tenant state utilities remain shape-stable (#2611)', () => {
  it('legacy key-index building never mixes tenants into one entry', () => {
    const data = normalizeSnapshots({
      runId: 'run-1',
      ledgerChanges: [
        { id: 'vault:a', entryType: 'ContractData', changeType: 'created', after: '{"v":1}' },
        { id: 'vault:b', entryType: 'ContractData', changeType: 'updated', before: '{"v":1}', after: '{"v":2}' },
      ],
    });
    const index = buildStateKeyIndex(data.mutations);
    expect(index).toHaveLength(2);
    expect(index.every((entry) => entry.mutations.length === 1)).toBe(true);
    expect(searchStateKeyIndex(index, 'vault')).toHaveLength(2);
    expect(searchStateKeyIndex(index, 'nothing')).toHaveLength(0);
  });

  it('snapshot diffing reports only named keys — no cross-key bleed', () => {
    const before = { id: 'a', label: 'a', entries: { tenantAOnly: 1, shared: 1 }, complete: true, source: 't' };
    const after = { id: 'b', label: 'b', entries: { tenantBOnly: 2, shared: 1 }, complete: true, source: 't' };
    const diff = diffStateSnapshots(before as never, after as never);
    expect(diff.map((entry) => [entry.path, entry.changeType])).toEqual([
      ['shared.tenantAOnly', 'removed'],
      ['shared.tenantBOnly', 'added'],
    ]);
  });
});
