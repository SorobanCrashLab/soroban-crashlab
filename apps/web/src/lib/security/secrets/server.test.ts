/** Audit + tenant-isolation tests for the secret store (#2578). */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  SecretAccessDeniedError,
  listSecretAccessLog,
  resetSecretStoreForTests,
  scopedSecrets,
} from './server';

const VALUE_A = 'sk_live_tenant_a_TOP_SECRET_123';
const VALUE_B = 'sk_live_tenant_b_TOP_SECRET_456';
const a = () => scopedSecrets({ tenantId: 'tenant-a', actor: 'user:alice' });
const b = () => scopedSecrets({ tenantId: 'tenant-b', actor: 'user:bob' });

beforeEach(async () => {
  resetSecretStoreForTests();
  await a().create({ integrationId: 'slack', name: 'token', value: VALUE_A });
  await b().create({ integrationId: 'slack', name: 'token', value: VALUE_B });
});

describe('scoped reads', () => {
  it('returns the tenant\'s own value', async () => {
    expect(await a().read({ tenantId: 'tenant-a', integrationId: 'slack', name: 'token' })).toBe(VALUE_A);
    expect(await b().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' })).toBe(VALUE_B);
  });

  it('fails a cross-tenant read and never returns the other tenant\'s value', async () => {
    await expect(a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' })).rejects.toBeInstanceOf(SecretAccessDeniedError);
  });

  it('cannot reach another tenant\'s secret by claiming its own tenant id (lookup is pinned to scope)', async () => {
    await a().create({ integrationId: 'only-a', name: 'k', value: 'x' });
    await expect(b().read({ tenantId: 'tenant-b', integrationId: 'only-a', name: 'k' })).rejects.toBeInstanceOf(SecretAccessDeniedError);
  });

  it('missing and cross-tenant failures are indistinguishable to the caller', async () => {
    const cross = await a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' }).catch((e) => e);
    const missing = await a().read({ tenantId: 'tenant-a', integrationId: 'slack', name: 'nope' }).catch((e) => e);
    expect(cross.message).toBe(missing.message);
  });

  it('list shows only the caller\'s tenant', async () => {
    const names = (await a().list()).map((m) => m.tenantId);
    expect(names).toEqual(['tenant-a']);
  });
});

describe('access audit trail', () => {
  it('records actor, tenant, target and outcome for every access, including denials', async () => {
    resetSecretStoreForTests();
    await a().create({ integrationId: 'slack', name: 'token', value: VALUE_A });
    await a().read({ tenantId: 'tenant-a', integrationId: 'slack', name: 'token' });
    await a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' }).catch(() => {});
    await a().read({ tenantId: 'tenant-a', integrationId: 'slack', name: 'missing' }).catch(() => {});
    await a().list();

    const log = listSecretAccessLog();
    expect(log.map((e) => [e.action, e.outcome])).toEqual([
      ['create', 'allowed'],
      ['read', 'allowed'],
      ['read', 'denied'],
      ['read', 'not_found'],
      ['list', 'allowed'],
    ]);
    expect(log.every((e) => e.actor === 'user:alice' && e.tenantId === 'tenant-a')).toBe(true);
    expect(log[2]).toMatchObject({ targetTenantId: 'tenant-b', integrationId: 'slack', name: 'token' });
    expect(log.every((e) => !Number.isNaN(Date.parse(e.at)))).toBe(true);
  });

  it('never contains secret values', async () => {
    await a().read({ tenantId: 'tenant-a', integrationId: 'slack', name: 'token' });
    await b().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' });
    await a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' }).catch(() => {});
    const dump = JSON.stringify(listSecretAccessLog());
    expect(dump).not.toContain(VALUE_A);
    expect(dump).not.toContain(VALUE_B);
    expect(dump).not.toContain('TOP_SECRET');
  });

  it('metadata and thrown errors never contain values', async () => {
    const meta = JSON.stringify(await a().list());
    expect(meta).not.toContain('TOP_SECRET');
    const err = await a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' }).catch((e) => e as Error);
    expect(`${err.message}${err.stack}`).not.toContain('TOP_SECRET');
  });

  it('can be filtered by tenant, surfacing cross-tenant probes against that tenant', async () => {
    await a().read({ tenantId: 'tenant-b', integrationId: 'slack', name: 'token' }).catch(() => {});
    const forB = listSecretAccessLog('tenant-b');
    expect(forB.some((e) => e.outcome === 'denied' && e.actor === 'user:alice')).toBe(true);
  });
});
