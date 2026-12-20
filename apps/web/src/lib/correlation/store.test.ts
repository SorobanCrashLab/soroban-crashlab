import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { manualLink, searchLinks } from './engine';
import {
  assertValidTenantId,
  parseTenantScopedKey,
  TenantIsolationError,
  tenantScopedKey,
  type CorrelationArtifact,
} from './model';
import { correlationStore, TenantScopedCorrelationStore } from './store';
import { GET as getLinksRoute, POST as postLinksRoute } from '@/app/api/correlation/links/route';
import { GET as getSuggestRoute } from '@/app/api/correlation/suggest/route';

const T = 1_700_000_000_000;

function makeArtifacts(): CorrelationArtifact[] {
  return [
    { id: 'a-run-1', type: 'run', title: 'Alpha run 1', timestamp: T, workspace: 'tenant-a', signature: 'sig-1' },
    { id: 'a-log-1', type: 'log', title: 'Alpha log 1', timestamp: T + 1_000, workspace: 'tenant-a', runId: 'a-run-1' },
    { id: 'b-run-1', type: 'run', title: 'Beta run 1', timestamp: T, workspace: 'tenant-b', signature: 'sig-1' },
    { id: 'b-log-1', type: 'log', title: 'Beta log 1', timestamp: T + 1_000, workspace: 'tenant-b', runId: 'b-run-1' },
  ];
}

describe('correlation tenant-prefixed keys (#2531)', () => {
  it('prefixes keys with tenant:<workspace>:<id> and round-trips cleanly', () => {
    const key = tenantScopedKey('tenant-a', 'man:a-log-1|a-run-1');
    expect(key).toBe('tenant:tenant-a:man:a-log-1|a-run-1');
    expect(parseTenantScopedKey(key)).toEqual({
      tenantId: 'tenant-a',
      resourceId: 'man:a-log-1|a-run-1',
    });
  });

  it('rejects empty or delimiter-spoofing tenant identifiers', () => {
    for (const bad of ['', '   ', 'tenant:b', 'a/b', 'tenant*']) {
      expect(() => assertValidTenantId(bad)).toThrow(TenantIsolationError);
    }
  });
});

describe('TenantScopedCorrelationStore isolation (#2531)', () => {
  const accessA = { workspaces: ['tenant-a'], canSeeRestricted: true };
  const accessB = { workspaces: ['tenant-b'], canSeeRestricted: true };

  it('stores links, sets, and audit logs under tenant-prefixed keys without cross-tenant leakage', () => {
    const store = new TenantScopedCorrelationStore(makeArtifacts());
    const linkA = store.putLink('tenant-a', manualLink('a-run-1', 'a-log-1', 'alice'));
    const linkB = store.putLink('tenant-b', manualLink('b-run-1', 'b-log-1', 'bob'));

    store.putSet('tenant-a', {
      id: 'shared-set-id',
      name: 'Alpha Investigation',
      artifactIds: ['a-run-1'],
      linkIds: [linkA.id],
      tags: ['alpha'],
      createdBy: 'alice',
      createdAt: new Date(T).toISOString(),
    });
    store.putSet('tenant-b', {
      id: 'shared-set-id',
      name: 'Beta Investigation',
      artifactIds: ['b-run-1'],
      linkIds: [linkB.id],
      tags: ['beta'],
      createdBy: 'bob',
      createdAt: new Date(T).toISOString(),
    });

    store.appendAudit('tenant-a', { at: new Date(T).toISOString(), actor: 'alice', action: 'link_created', linkId: linkA.id });
    store.appendAudit('tenant-b', { at: new Date(T).toISOString(), actor: 'bob', action: 'link_created', linkId: linkB.id });

    // Keys are strictly prefixed
    expect(store.keysForTenant('tenant-a').every((k) => k.startsWith('tenant:tenant-a:'))).toBe(true);
    expect(store.keysForTenant('tenant-b').every((k) => k.startsWith('tenant:tenant-b:'))).toBe(true);
    expect(store.links.has(`tenant:tenant-a:${linkA.id}`)).toBe(true);
    expect(store.sets.has('tenant:tenant-a:shared-set-id')).toBe(true);
    expect(store.sets.has('tenant:tenant-b:shared-set-id')).toBe(true);

    // Same set ID resolves independently per tenant
    expect(store.getSet('shared-set-id', accessA)?.name).toBe('Alpha Investigation');
    expect(store.getSet('shared-set-id', accessB)?.name).toBe('Beta Investigation');

    // List operations return strictly scoped data
    expect(store.listLinks(accessA).map((l) => l.id)).toEqual([linkA.id]);
    expect(store.listLinks(accessB).map((l) => l.id)).toEqual([linkB.id]);
    expect(store.listSets(accessA).map((s) => s.name)).toEqual(['Alpha Investigation']);
    expect(store.listAudit(accessA).map((a) => a.actor)).toEqual(['alice']);
    expect(store.listAudit(accessB).map((a) => a.actor)).toEqual(['bob']);
  });

  it('fails closed when reading or deleting another tenant link, set, or artifact by ID', () => {
    const store = new TenantScopedCorrelationStore(makeArtifacts());
    const linkB = store.putLink('tenant-b', manualLink('b-run-1', 'b-log-1', 'bob'));
    store.putSet('tenant-b', {
      id: 'beta-only-set',
      name: 'Secret Beta Set',
      artifactIds: ['b-run-1'],
      linkIds: [linkB.id],
      tags: [],
      createdBy: 'bob',
      createdAt: new Date(T).toISOString(),
    });

    expect(() => store.getLink(linkB.id, accessA)).toThrow(TenantIsolationError);
    expect(() => store.deleteLink(linkB.id, accessA)).toThrow(TenantIsolationError);
    expect(() => store.getSet('beta-only-set', accessA)).toThrow(TenantIsolationError);
    expect(() => store.getArtifact('b-run-1', accessA)).toThrow(TenantIsolationError);

    // Foreign link remains untouched after denied delete
    expect(store.getLink(linkB.id, accessB)?.id).toBe(linkB.id);
  });

  it('rejects cross-tenant link and set writes', () => {
    const store = new TenantScopedCorrelationStore(makeArtifacts());
    const linkB = store.putLink('tenant-b', manualLink('b-run-1', 'b-log-1', 'bob'));

    // Cannot create link spanning tenant-a and tenant-b
    expect(() => store.putLink('tenant-a', manualLink('a-run-1', 'b-run-1', 'alice'))).toThrow(
      TenantIsolationError,
    );

    // Cannot create set in tenant-a referencing tenant-b artifact or link
    expect(() =>
      store.putSet('tenant-a', {
        id: 'bad-set',
        name: 'Cross-tenant set',
        artifactIds: ['b-run-1'],
        linkIds: [],
        tags: [],
        createdBy: 'alice',
        createdAt: new Date(T).toISOString(),
      }),
    ).toThrow(TenantIsolationError);

    expect(() =>
      store.putSet('tenant-a', {
        id: 'bad-set-2',
        name: 'Cross-tenant link set',
        artifactIds: ['a-run-1'],
        linkIds: [linkB.id],
        tags: [],
        createdBy: 'alice',
        createdAt: new Date(T).toISOString(),
      }),
    ).toThrow(TenantIsolationError);
  });

  it('scopes searchLinks to the caller access context and drops cross-workspace links', () => {
    const artifacts = makeArtifacts();
    const links = [
      manualLink('a-run-1', 'a-log-1', 'alice', new Date(T), 'tenant-a'),
      manualLink('b-run-1', 'b-log-1', 'bob', new Date(T), 'tenant-b'),
      manualLink('a-run-1', 'b-run-1', 'mallory', new Date(T)),
    ];

    const hitsA = searchLinks(links, artifacts, { access: accessA });
    expect(hitsA.map((l) => l.from)).toEqual(['a-run-1']);
    expect(hitsA.map((l) => l.to)).toEqual(['a-log-1']);
  });
});

describe('correlation API routes enforce tenant isolation (#2531)', () => {
  it('isolates sets, audit entries, unlink, bundle, and suggestions across default vs tenant-b', async () => {
    // Seed a link and set in default workspace via POST
    const createLinkReq = new NextRequest('http://localhost/api/correlation/links', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crashlab-role': 'maintainer',
        'x-crashlab-user': 'alice',
        'x-crashlab-workspace': 'default',
      },
      body: JSON.stringify({ action: 'link', from: 'run-1042', to: 'trace-7781' }),
    });
    const linkRes = await postLinksRoute(createLinkReq);
    expect(linkRes.status).toBe(201);
    const { link } = (await linkRes.json()) as { link: { id: string } };

    const createSetReq = new NextRequest('http://localhost/api/correlation/links', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crashlab-role': 'maintainer',
        'x-crashlab-user': 'alice',
        'x-crashlab-workspace': 'default',
      },
      body: JSON.stringify({
        action: 'create_set',
        name: 'Default-only set',
        artifactIds: ['run-1042'],
        linkIds: [link.id],
      }),
    });
    const setRes = await postLinksRoute(createSetReq);
    expect(setRes.status).toBe(201);
    const { set } = (await setRes.json()) as { set: { id: string } };

    // Tenant B GET must see zero default links, zero default sets, zero default audit rows
    const getB = await getLinksRoute(
      new NextRequest('http://localhost/api/correlation/links', {
        headers: { 'x-crashlab-workspace': 'tenant-b', 'x-crashlab-role': 'maintainer' },
      }),
    );
    expect(getB.status).toBe(200);
    const dataB = (await getB.json()) as {
      artifacts: Array<{ workspace: string }>;
      links: Array<{ id: string }>;
      sets: Array<{ id: string }>;
      audit: Array<{ actor: string }>;
    };
    expect(dataB.artifacts.every((a) => a.workspace === 'tenant-b')).toBe(true);
    expect(dataB.links).toHaveLength(0);
    expect(dataB.sets.some((s) => s.id === set.id)).toBe(false);
    expect(dataB.audit.some((a) => a.actor === 'alice')).toBe(false);

    // Tenant B trying to bundle or unlink default's IDs must receive 403 Forbidden
    const bundleB = await postLinksRoute(
      new NextRequest('http://localhost/api/correlation/links', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-crashlab-role': 'maintainer',
          'x-crashlab-user': 'mallory',
          'x-crashlab-workspace': 'tenant-b',
        },
        body: JSON.stringify({ action: 'bundle', id: set.id }),
      }),
    );
    expect(bundleB.status).toBe(403);

    const unlinkB = await postLinksRoute(
      new NextRequest('http://localhost/api/correlation/links', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-crashlab-role': 'maintainer',
          'x-crashlab-user': 'mallory',
          'x-crashlab-workspace': 'tenant-b',
        },
        body: JSON.stringify({ action: 'unlink', id: link.id }),
      }),
    );
    expect(unlinkB.status).toBe(403);

    // Suggestions for tenant-b never include default artifacts
    const suggestB = await getSuggestRoute(
      new NextRequest('http://localhost/api/correlation/suggest?focus=run-1042', {
        headers: { 'x-crashlab-workspace': 'tenant-b' },
      }),
    );
    expect(suggestB.status).toBe(200);
    const suggestBody = (await suggestB.json()) as { suggestions: unknown[] };
    expect(suggestBody.suggestions).toHaveLength(0);

    // Invalid tenant header fails closed with 400
    const badHeader = await getLinksRoute(
      new NextRequest('http://localhost/api/correlation/links', {
        headers: { 'x-crashlab-workspace': 'tenant:spoof' },
      }),
    );
    expect(badHeader.status).toBe(400);

    // Verify keys stored in singleton store are tenant-prefixed
    expect(correlationStore.links.has(`tenant:default:${link.id}`)).toBe(true);
    expect(correlationStore.sets.has(`tenant:default:${set.id}`)).toBe(true);
  });
});
